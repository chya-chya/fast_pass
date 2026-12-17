#!/usr/bin/env bash
# 컨트롤러 EC2에서 systemd(fast-pass-auto.service)로 실행된다.
# 성공·실패·시간 초과 어느 경우든 종료 후 teardown.sh(ExecStopPost)가 실행되어
# 결과를 결과 버킷에 복사하고 terraform destroy 뒤 이 인스턴스를 종료한다.
set -Eeuo pipefail
shopt -s inherit_errexit

: "${RUN_ID:?}" "${GIT_SHA:?}" "${RESULTS_BUCKET:?}" "${MAX_HOURS:?}" "${OWNER:?}"
export AWS_REGION AWS_DEFAULT_REGION AWS_PAGER=''
export HOME=/root
auto_dir=/opt/fast-pass-auto
repo="${auto_dir}/repo"
tf_dir="${repo}/infra/load-test"
state_dir="${auto_dir}/state"
results_prefix="s3://${RESULTS_BUCKET}/runs/${RUN_ID}"
install -d -m 0700 "${state_dir}"
started_at="$(cat "${auto_dir}/started-at")"
deadline=$((started_at + MAX_HOURS * 3600))

phase() {
  local name="$1" detail="${2:-}"
  printf '%s\n' "${name}" >"${state_dir}/phase"
  echo "===== [$(date -u +%FT%TZ)] PHASE ${name} ${detail}"
  jq -n --arg runId "${RUN_ID}" --arg phase "${name}" --arg detail "${detail}" \
    --arg updatedAt "$(date -u +%FT%TZ)" --arg gitSha "${GIT_SHA}" \
    --arg deadline "$(date -u -d "@${deadline}" +%FT%TZ)" \
    '{runId:$runId, state:"RUNNING", phase:$phase, detail:$detail, gitSha:$gitSha, updatedAt:$updatedAt, autoTeardownBy:$deadline}' \
    | aws s3 cp - "${results_prefix}/status.json" --content-type application/json --only-show-errors || true
}

# 진행 로그를 2분마다 결과 버킷에 올린다 (서비스 종료 시 systemd가 함께 정리한다).
( while sleep 120; do aws s3 cp /var/log/fast-pass-auto.log "${results_prefix}/controller.log" --only-show-errors || true; done ) &

save_state() {
  if [[ -f "${tf_dir}/terraform.tfstate" ]]; then
    aws s3 cp "${tf_dir}/terraform.tfstate" "s3://${RESULTS_BUCKET}/private/${RUN_ID}/terraform.tfstate" \
      --sse AES256 --only-show-errors || true
  fi
}

phase INSTALL_TOOLS
dnf install -y docker jq git tar xz gzip unzip util-linux dnf-plugins-core >/dev/null
systemctl enable --now docker
if ! swapon --show | grep -q /swapfile; then
  fallocate -l 4G /swapfile && chmod 600 /swapfile && mkswap /swapfile >/dev/null && swapon /swapfile
fi
dnf config-manager --add-repo https://rpm.releases.hashicorp.com/AmazonLinux/hashicorp.repo >/dev/null
dnf install -y terraform >/dev/null
node_dist='https://nodejs.org/dist/latest-v22.x'
node_tarball="$(curl -fsSL "${node_dist}/SHASUMS256.txt" | awk '/linux-x64\.tar\.xz$/ {print $2}')"
curl -fsSL "${node_dist}/${node_tarball}" -o "/tmp/${node_tarball}"
(cd /tmp && curl -fsSL "${node_dist}/SHASUMS256.txt" | grep " ${node_tarball}\$" | sha256sum -c -)
tar -xJf "/tmp/${node_tarball}" -C /usr/local --strip-components=1
terraform version
node --version
docker version --format '{{.Server.Version}}'

phase NPM_INSTALL
cd "${repo}"
npm ci --ignore-scripts --no-audit --no-fund >/dev/null

phase PREFLIGHT
account_id="$(aws sts get-caller-identity --query Account --output text)"
db_engine_version='16.15'
if [[ -z "$(aws rds describe-db-engine-versions --engine postgres --engine-version "${db_engine_version}" \
  --query 'DBEngineVersions[0].EngineVersion' --output text 2>/dev/null | grep -v None || true)" ]]; then
  db_engine_version="$(aws rds describe-db-engine-versions --engine postgres --query \
    "DBEngineVersions[?starts_with(EngineVersion, '16.')].EngineVersion" --output text | tr '\t' '\n' | sort -V | tail -1)"
fi
[[ "${db_engine_version}" =~ ^16\.[0-9]+$ ]] || { echo 'no PostgreSQL 16 engine available' >&2; exit 1; }
echo "account=${account_id} postgres=${db_engine_version}"

environment_id="${RUN_ID}"
generator_lifetime=$((MAX_HOURS + 1))
budget_email='null'
[[ -n "${NOTIFY_EMAIL:-}" ]] && budget_email="\"${NOTIFY_EMAIL}\""
write_tfvars() {
  local app_digest="$1" runner_digest="$2"
  cat >"${tf_dir}/terraform.tfvars" <<TFVARS
aws_region                        = "${AWS_REGION}"
environment_id                    = "${environment_id}"
app_build_sha                     = "${GIT_SHA}"
app_image_digest                  = ${app_digest}
runner_image_digest               = ${runner_digest}
runner_build_sha                  = null
enable_load_generator             = false
enable_runner_image_build         = false
load_generator_max_lifetime_hours = ${generator_lifetime}
artifact_bucket_force_destroy     = true
ecr_force_delete                  = true
db_engine_version                 = "${db_engine_version}"
app_cpu_credits                   = "unlimited"
monthly_budget_usd                = 30
budget_notification_email         = ${budget_email}
TFVARS
}

phase TERRAFORM_BASE 'VPC, ECR, S3, RDS, Redis'
write_tfvars null null
echo "${environment_id}" >"${state_dir}/environment-id"
terraform -chdir="${tf_dir}" init -input=false >/dev/null
trap save_state EXIT
terraform -chdir="${tf_dir}" apply -input=false -auto-approve -lock-timeout=2m
save_state

phase BUILD_IMAGES
app_repo="$(terraform -chdir="${tf_dir}" output -raw ecr_repository_url)"
runner_repo="$(terraform -chdir="${tf_dir}" output -raw runner_ecr_repository_url)"
aws ecr get-login-password | docker login --username AWS --password-stdin "${app_repo%%/*}"
image_tag="${RUN_ID}-${GIT_SHA:0:12}"
build_and_push() {
  local repository="$1" dockerfile="$2"
  docker build --platform linux/amd64 -f "${dockerfile}" -t "${repository}:${image_tag}" . >&2
  docker push "${repository}:${image_tag}" >&2
  aws ecr describe-images --repository-name "${repository#*/}" --image-ids "imageTag=${image_tag}" \
    --query 'imageDetails[0].imageDigest' --output text
}
app_digest="$(build_and_push "${app_repo}" Dockerfile)"
runner_digest="$(build_and_push "${runner_repo}" k6/remote/Dockerfile)"
[[ "${app_digest}" =~ ^sha256:[0-9a-f]{64}$ && "${runner_digest}" =~ ^sha256:[0-9a-f]{64}$ ]]
docker image prune -af >/dev/null || true
echo "app=${app_digest} runner=${runner_digest}"

phase TERRAFORM_APP_FLEET 'EC2 x7, ALB'
write_tfvars "\"${app_digest}\"" "\"${runner_digest}\""
terraform -chdir="${tf_dir}" apply -input=false -auto-approve -lock-timeout=2m
save_state

phase WAIT_HEALTHY
target_group_arn="$(terraform -chdir="${tf_dir}" output -raw target_group_arn)"
healthy=0
for _ in $(seq 1 90); do
  healthy="$(aws elbv2 describe-target-health --target-group-arn "${target_group_arn}" \
    --query "length(TargetHealthDescriptions[?TargetHealth.State=='healthy'])" --output text)"
  [[ "${healthy}" == 7 ]] && break
  sleep 20
done
[[ "${healthy}" == 7 ]] || { echo "only ${healthy}/7 targets healthy after 30 minutes" >&2; exit 1; }

phase START_GENERATOR
k6/manage-remote-generator start --execute | tee "${state_dir}/generator.json"
save_state

phase PUBLISH_APPROVAL
approval_id="${RUN_ID}"
approval_file="${state_dir}/remote-approval.json"
now_epoch="$(date -u +%s)"
window_end=$((deadline - 15 * 60))
[[ $((window_end - now_epoch)) -le $((24 * 3600)) ]] || window_end=$((now_epoch + 24 * 3600))
k6/prepare-remote-approval \
  --approval-id "${approval_id}" \
  --approved-by "${OWNER} (unattended auto-run requested 2026-12-08)" \
  --cost-owner "${OWNER}" \
  --incident-owner "${OWNER} (automatic teardown: infra/auto-run)" \
  --starts-at "$(date -u -d "@${now_epoch}" +%FT%TZ)" \
  --ends-at "$(date -u -d "@${window_end}" +%FT%TZ)" \
  --baseline-absence-reason 'Fresh AWS account; no immutable baseline image was built in this account, so only candidate absolute values are reported.' \
  --baseline-absence-evidence 'infra/auto-run/README.md and docs/performance/EXECUTION_PROMPTS.md stage 12' \
  --output "${approval_file}" \
  --acknowledge-candidate-only
# 새로 띄운 t3는 standard 모드에서 CPU 크레딧이 0부터 시작해 watchdog의
# APP_CPU_CREDIT_LOW로 첫 Run부터 거부된다. 앱 서버를 unlimited 모드로 띄웠으므로
# 크레딧 고갈에 따른 스로틀링이 없고, 크레딧 잔량 기준은 의미가 없어 0으로 둔다.
# STABLE_RPS(기본 100)에 맞춰 탐색 단계, 요청 예산, VU 할당과 spike 부하를 같은 비율로 키운다.
# 기본값 100이면 기존 승인서 예시와 같은 값이 된다.
jq --argjson rps "${STABLE_RPS:-100}" '
  .abort.minimumCpuCreditBalance = 0
  | .execution.stableRps = $rps
  | .execution.rpsExploreStages = [$rps / 4, $rps / 2, $rps * 3 / 4, $rps]
  | .execution.rpsRequestBudget = $rps * 200
  | .execution.preAllocatedVus = $rps
  | .execution.maxVus = ([$rps * 5, $rps * 3 + 200] | min)
  | .execution.spikeBaselineRps = ($rps * 65 / 100)
  | .execution.spikePeakRps = ($rps * 110 / 100)
' "${approval_file}" >"${approval_file}.tmp"
chmod 0600 "${approval_file}.tmp"
mv "${approval_file}.tmp" "${approval_file}"
k6/publish-remote-approval --file "${approval_file}" --publish | tee "${state_dir}/published.json"
version_id="$(jq -r '.versionId' "${state_dir}/published.json")"
checksum="$(jq -r '.checksum' "${state_dir}/published.json")"
artifact_bucket="$(terraform -chdir="${tf_dir}" output -raw artifact_bucket_name)"
export REMOTE_APPROVAL_BUCKET="${artifact_bucket}"
aws s3 cp "${approval_file}" "${results_prefix}/remote-approval.json" --only-show-errors

phase VALIDATE
k6/run-remote validate --approval-id "${approval_id}" --version-id "${version_id}" --checksum "${checksum}" \
  | tee "${state_dir}/matrix.json"
aws s3 cp "${state_dir}/matrix.json" "${results_prefix}/matrix.json" --only-show-errors

phase EXECUTE "$(jq length "${state_dir}/matrix.json") runs"
k6/execute-remote-session --approval-id "${approval_id}" --version-id "${version_id}" \
  --checksum "${checksum}" --execute | tee "${state_dir}/execute.json"
save_state

echo SUCCEEDED >"${state_dir}/result"
phase DONE 'all runs finished; teardown follows'
