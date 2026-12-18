#!/usr/bin/env bash
# FastPass 12단계 무인 부하 테스트 시작 스크립트.
# 새 AWS 계정의 CloudShell에서 한 번 실행한다 (서울 ap-northeast-2 또는 시드니 ap-southeast-2). 자격 증명은 CloudShell의
# 로그인 세션을 그대로 쓰며 어디에도 저장하지 않는다.
#
#   curl -fsSL https://raw.githubusercontent.com/chya-chya/fast_pass/auto-load-test/infra/auto-run/bootstrap.sh -o bootstrap.sh
#   bash bootstrap.sh
#
# 선택 환경 변수
#   NOTIFY_EMAIL   완료·실패 알림을 받을 이메일 (구독 확인 메일을 한 번 눌러야 한다)
#   MAX_HOURS      컨트롤러가 테스트를 진행할 수 있는 최대 시간 (기본 10, 8~20)
#   GIT_REF        실행할 브랜치 (기본 main)
#   STABLE_RPS     확정 부하 기준 RPS (기본 100, 100~1000 사이 20의 배수). 탐색·확정·spike·soak가 이 값에 비례한다.
#   OWNER          승인서에 기록할 책임자 (기본 chya-chya)
#   REGION         실행 리전 (기본: CloudShell의 현재 리전)
set -Eeuo pipefail

REGION="${REGION:-${AWS_REGION:-${AWS_DEFAULT_REGION:-ap-southeast-2}}}"
case "${REGION}" in
  ap-northeast-2|ap-southeast-2) ;;
  *) printf '중단: 지원하지 않는 리전 %s (ap-northeast-2 또는 ap-southeast-2)\n' "${REGION}" >&2; exit 1 ;;
esac
export AWS_REGION="${REGION}" AWS_DEFAULT_REGION="${REGION}" AWS_PAGER=''
REPO_URL='https://github.com/chya-chya/fast_pass.git'
GIT_REF="${GIT_REF:-main}"
MAX_HOURS="${MAX_HOURS:-10}"
STABLE_RPS="${STABLE_RPS:-100}"
OWNER="${OWNER:-chya-chya}"
NOTIFY_EMAIL="${NOTIFY_EMAIL:-}"
PREFIX='fast-pass-auto'
TAGS_EC2='{Key=Project,Value=fast_pass},{Key=Environment,Value=load-test},{Key=ManagedBy,Value=fast-pass-auto},{Key=Disposable,Value=true}'

say() { printf '\n[%s] %s\n' "$(date -u +%H:%M:%S)" "$*"; }
die() { printf '\n중단: %s\n' "$*" >&2; exit 1; }

[[ "${MAX_HOURS}" =~ ^[0-9]+$ && "${MAX_HOURS}" -ge 8 && "${MAX_HOURS}" -le 20 ]] \
  || die 'MAX_HOURS는 8~20 사이 정수여야 합니다.'
[[ "${STABLE_RPS}" =~ ^[0-9]+$ && "${STABLE_RPS}" -ge 100 && "${STABLE_RPS}" -le 1000 && $((STABLE_RPS % 20)) -eq 0 ]] \
  || die 'STABLE_RPS는 100~1000 사이 20의 배수여야 합니다.'
for tool in aws git jq zip; do command -v "${tool}" >/dev/null || die "${tool} 명령이 없습니다 (CloudShell에서 실행하세요)."; done

account_id="$(aws sts get-caller-identity --query Account --output text)"
caller_arn="$(aws sts get-caller-identity --query Arn --output text)"
say "AWS 계정 ${account_id} / ${AWS_REGION} / ${caller_arn}"

# 1. 이미 실행 중인 무인 테스트가 있으면 중복 실행하지 않는다.
active="$(aws ec2 describe-instances \
  --filters "Name=tag:Name,Values=${PREFIX}-controller" 'Name=instance-state-name,Values=pending,running,stopping' \
  --query 'Reservations[].Instances[].InstanceId' --output text)"
[[ -z "${active}" ]] || die "이미 실행 중인 컨트롤러가 있습니다: ${active}"
leftover="$(aws ec2 describe-instances \
  --filters 'Name=tag:Project,Values=fast_pass' 'Name=instance-state-name,Values=pending,running,stopping,stopped' \
  --query 'Reservations[].Instances[].InstanceId' --output text)"
[[ -z "${leftover}" ]] || die "이전 테스트의 EC2가 남아 있습니다: ${leftover} (bash destroy-now.sh로 먼저 정리하세요)"

# 2. 동시에 필요한 vCPU: 앱 7대(14) + 발생기(2) + 컨트롤러(2) = 18.
quota="$(aws service-quotas get-service-quota --service-code ec2 --quota-code L-1216C47A \
  --query 'Quota.Value' --output text 2>/dev/null || echo 0)"
quota="${quota%.*}"
if [[ "${quota}" -lt 18 ]]; then
  aws service-quotas request-service-quota-increase --service-code ec2 --quota-code L-1216C47A \
    --desired-value 20 >/dev/null 2>&1 || true
  die "EC2 On-Demand Standard vCPU 한도가 ${quota}개입니다. 18개 이상이 필요해 20개로 증가 요청을 보냈습니다. 승인 메일을 받은 뒤 다시 실행하세요."
fi
say "vCPU 한도 ${quota}개 확인"

# 2-1. 조직 SCP 등으로 막힌 작업이 없는지 아무것도 만들지 않고 먼저 확인한다.
ami_id="$(aws ssm get-parameter --name /aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64 \
  --query Parameter.Value --output text)"
default_vpc="$(aws ec2 describe-vpcs --filters Name=is-default,Values=true --query 'Vpcs[0].VpcId' --output text)"
[[ "${default_vpc}" == vpc-* ]] || aws ec2 create-default-vpc >/dev/null
for instance_type in t3.small c7i-flex.large; do
  dry_run="$(aws ec2 run-instances --dry-run --image-id "${ami_id}" --instance-type "${instance_type}" 2>&1 || true)"
  [[ "${dry_run}" == *DryRunOperation* ]] || die "${instance_type} 실행 권한 확인 실패: ${dry_run}"
done
aws rds describe-db-instances --max-records 20 >/dev/null || die 'RDS 사용 권한이 없습니다.'
aws elasticache describe-replication-groups --max-records 20 >/dev/null || die 'ElastiCache 사용 권한이 없습니다.'
aws elbv2 describe-load-balancers --page-size 1 >/dev/null || die 'ALB 사용 권한이 없습니다.'
first_azs="$(aws ec2 describe-availability-zones --filters Name=state,Values=available \
  --query 'sort_by(AvailabilityZones,&ZoneName)[0:2].ZoneName' --output text)"
generator_azs="$(aws ec2 describe-instance-type-offerings --location-type availability-zone \
  --filters Name=instance-type,Values=c7i-flex.large --query 'InstanceTypeOfferings[].Location' --output text | tr -s '\t\n' '  ')"
az_ok=0
for az in ${first_azs}; do [[ " ${generator_azs} " == *" ${az} "* ]] && az_ok=1; done
[[ ${az_ok} -eq 1 ]] || die "c7i-flex.large를 제공하는 AZ가 없습니다 (사용 AZ: ${first_azs}, 제공 AZ: ${generator_azs})."
say "권한 사전 점검 통과 (EC2 t3.small·c7i-flex.large, RDS, ElastiCache, ALB)"

# 3. 실행할 소스 커밋을 고정한다.
git_sha="$(git ls-remote "${REPO_URL}" "refs/heads/${GIT_REF}" | awk '{print $1}')"
[[ "${git_sha}" =~ ^[0-9a-f]{40}$ ]] || die "브랜치 ${GIT_REF}를 찾지 못했습니다."
run_id="auto-$(date -u +%Y%m%d%H%M)"
say "실행 ID ${run_id}, 커밋 ${git_sha}"

# 4. 결과 버킷: 테스트 환경과 분리되어 철거 후에도 남는다.
results_bucket="fast-pass-results-${account_id}"
if ! aws s3api head-bucket --bucket "${results_bucket}" 2>/dev/null; then
  aws s3api create-bucket --bucket "${results_bucket}" \
    --create-bucket-configuration "LocationConstraint=${AWS_REGION}" >/dev/null
fi
aws s3api put-public-access-block --bucket "${results_bucket}" \
  --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
aws s3api put-bucket-versioning --bucket "${results_bucket}" --versioning-configuration Status=Enabled
aws s3api put-bucket-encryption --bucket "${results_bucket}" \
  --server-side-encryption-configuration '{"Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"AES256"}}]}'
aws s3api put-bucket-tagging --bucket "${results_bucket}" --tagging 'TagSet=[{Key=ManagedBy,Value=fast-pass-auto},{Key=Retain,Value=true}]'
say "결과 버킷 s3://${results_bucket}"

ensure_role() {
  local name="$1" service="$2"
  if ! aws iam get-role --role-name "${name}" >/dev/null 2>&1; then
    aws iam create-role --role-name "${name}" \
      --assume-role-policy-document "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Principal\":{\"Service\":\"${service}\"},\"Action\":\"sts:AssumeRole\"}]}" \
      --tags Key=ManagedBy,Value=fast-pass-auto >/dev/null
  fi
}

# 5. SNS 알림(선택)
topic_arn=''
if [[ -n "${NOTIFY_EMAIL}" ]]; then
  topic_arn="$(aws sns create-topic --name "${PREFIX}-notify" --query TopicArn --output text)"
  existing="$(aws sns list-subscriptions-by-topic --topic-arn "${topic_arn}" \
    --query "Subscriptions[?Endpoint=='${NOTIFY_EMAIL}'].SubscriptionArn" --output text)"
  if [[ -z "${existing}" ]]; then
    aws sns subscribe --topic-arn "${topic_arn}" --protocol email --notification-endpoint "${NOTIFY_EMAIL}" >/dev/null
    say "알림 구독 확인 메일을 ${NOTIFY_EMAIL}로 보냈습니다. 메일의 Confirm 링크를 눌러 주세요."
  fi
fi

# 6. 최종 안전장치: Lambda 킬스위치 + 1회성 EventBridge Scheduler.
ensure_role "${PREFIX}-killswitch" lambda.amazonaws.com
aws iam put-role-policy --role-name "${PREFIX}-killswitch" --policy-name killswitch --policy-document "$(jq -nc \
  --arg bucket "arn:aws:s3:::${results_bucket}/*" '{Version:"2012-10-17",Statement:[
    {Effect:"Allow",Action:["ec2:DescribeInstances","ec2:TerminateInstances","ec2:DescribeAddresses","ec2:ReleaseAddress",
      "elasticloadbalancing:DescribeLoadBalancers","elasticloadbalancing:DescribeTargetGroups","elasticloadbalancing:DescribeTags",
      "elasticloadbalancing:DeleteLoadBalancer","elasticloadbalancing:DeleteTargetGroup",
      "rds:DescribeDBInstances","rds:DeleteDBInstance","rds:ListTagsForResource",
      "elasticache:DescribeReplicationGroups","elasticache:DeleteReplicationGroup","elasticache:ListTagsForResource",
      "sns:Publish","logs:CreateLogGroup","logs:CreateLogStream","logs:PutLogEvents"],Resource:"*"},
    {Effect:"Allow",Action:["s3:PutObject"],Resource:$bucket}]}')"
ensure_role "${PREFIX}-scheduler" scheduler.amazonaws.com
aws iam put-role-policy --role-name "${PREFIX}-scheduler" --policy-name invoke --policy-document \
  "{\"Version\":\"2012-10-17\",\"Statement\":[{\"Effect\":\"Allow\",\"Action\":\"lambda:InvokeFunction\",\"Resource\":\"arn:aws:lambda:${AWS_REGION}:${account_id}:function:${PREFIX}-killswitch\"}]}"
ensure_role "${PREFIX}-controller" ec2.amazonaws.com
aws iam attach-role-policy --role-name "${PREFIX}-controller" --policy-arn arn:aws:iam::aws:policy/AdministratorAccess
if ! aws iam get-instance-profile --instance-profile-name "${PREFIX}-controller" >/dev/null 2>&1; then
  aws iam create-instance-profile --instance-profile-name "${PREFIX}-controller" >/dev/null
  aws iam add-role-to-instance-profile --instance-profile-name "${PREFIX}-controller" --role-name "${PREFIX}-controller"
fi
say 'IAM 역할 전파 대기 (20초)'
sleep 20

work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT
curl -fsSL "https://raw.githubusercontent.com/chya-chya/fast_pass/${git_sha}/infra/auto-run/killswitch.py" -o "${work}/killswitch.py"
(cd "${work}" && zip -q killswitch.zip killswitch.py)
lambda_env="Variables={RESULTS_BUCKET=${results_bucket},TOPIC_ARN=${topic_arn},PROJECT_TAG=fast_pass}"
if aws lambda get-function --function-name "${PREFIX}-killswitch" >/dev/null 2>&1; then
  aws lambda update-function-code --function-name "${PREFIX}-killswitch" --zip-file "fileb://${work}/killswitch.zip" >/dev/null
  aws lambda wait function-updated --function-name "${PREFIX}-killswitch"
  aws lambda update-function-configuration --function-name "${PREFIX}-killswitch" --environment "${lambda_env}" >/dev/null
else
  for attempt in 1 2 3 4 5; do
    if aws lambda create-function --function-name "${PREFIX}-killswitch" --runtime python3.12 \
      --handler killswitch.handler --timeout 300 --memory-size 256 \
      --role "arn:aws:iam::${account_id}:role/${PREFIX}-killswitch" \
      --zip-file "fileb://${work}/killswitch.zip" --environment "${lambda_env}" >/dev/null; then
      break
    fi
    [[ ${attempt} -lt 5 ]] || die 'Lambda 킬스위치를 만들지 못했습니다.'
    sleep 10
  done
fi
aws lambda wait function-active-v2 --function-name "${PREFIX}-killswitch"

kill_at="$(date -u -d "+$((MAX_HOURS + 2)) hours" +%Y-%m-%dT%H:%M:%S)"
aws scheduler create-schedule --name "${PREFIX}-killswitch-${run_id}" \
  --schedule-expression "at(${kill_at})" --schedule-expression-timezone UTC \
  --flexible-time-window Mode=OFF --action-after-completion DELETE \
  --target "{\"Arn\":\"arn:aws:lambda:${AWS_REGION}:${account_id}:function:${PREFIX}-killswitch\",\"RoleArn\":\"arn:aws:iam::${account_id}:role/${PREFIX}-scheduler\",\"Input\":\"{\\\"runId\\\":\\\"${run_id}\\\",\\\"reason\\\":\\\"scheduled-deadline\\\"}\"}" >/dev/null
say "킬스위치 예약: ${kill_at} UTC (이때 Project=fast_pass 태그 과금 자원을 모두 강제 삭제)"

# 7. 컨트롤러 EC2
vpc_id="$(aws ec2 describe-vpcs --filters Name=is-default,Values=true --query 'Vpcs[0].VpcId' --output text)"
[[ "${vpc_id}" == vpc-* ]] || aws ec2 create-default-vpc >/dev/null
vpc_id="$(aws ec2 describe-vpcs --filters Name=is-default,Values=true --query 'Vpcs[0].VpcId' --output text)"
subnet_id="$(aws ec2 describe-subnets --filters "Name=vpc-id,Values=${vpc_id}" Name=default-for-az,Values=true \
  --query 'Subnets[0].SubnetId' --output text)"
user_data="${work}/user-data.sh"
cat >"${user_data}" <<USERDATA
#!/bin/bash
set -euxo pipefail
# 어떤 경우에도 컨트롤러는 MAX_HOURS + 1.5시간 뒤 스스로 종료(=EC2 삭제)된다.
systemd-run --unit=fast-pass-auto-hard-stop --on-active=$((MAX_HOURS * 60 + 90))min /usr/sbin/shutdown -h now
trap '/usr/sbin/shutdown -h +1' ERR
install -d -m 0700 /opt/fast-pass-auto
cat >/opt/fast-pass-auto/config.env <<'CONFIG'
RUN_ID=${run_id}
GIT_SHA=${git_sha}
REPO_URL=${REPO_URL}
RESULTS_BUCKET=${results_bucket}
TOPIC_ARN=${topic_arn}
MAX_HOURS=${MAX_HOURS}
STABLE_RPS=${STABLE_RPS}
OWNER=${OWNER}
NOTIFY_EMAIL=${NOTIFY_EMAIL}
KILL_SCHEDULE=${PREFIX}-killswitch-${run_id}
AWS_REGION=${AWS_REGION}
AWS_DEFAULT_REGION=${AWS_REGION}
AWS_PAGER=
CONFIG
date -u +%s >/opt/fast-pass-auto/started-at
dnf install -y git
git clone --filter=blob:none ${REPO_URL} /opt/fast-pass-auto/repo
git -C /opt/fast-pass-auto/repo checkout --detach ${git_sha}
cat >/etc/systemd/system/fast-pass-auto.service <<'UNIT'
[Unit]
Description=FastPass unattended load test
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
EnvironmentFile=/opt/fast-pass-auto/config.env
WorkingDirectory=/opt/fast-pass-auto/repo
ExecStart=/bin/bash /opt/fast-pass-auto/repo/infra/auto-run/controller.sh
ExecStopPost=/bin/bash /opt/fast-pass-auto/repo/infra/auto-run/teardown.sh
RuntimeMaxSec=${MAX_HOURS}h
TimeoutStopSec=80min
KillMode=control-group
Restart=no
StandardOutput=append:/var/log/fast-pass-auto.log
StandardError=append:/var/log/fast-pass-auto.log

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl start --no-block fast-pass-auto.service
USERDATA

instance_id=''
for attempt in 1 2 3 4 5 6; do
  # 새 인스턴스 프로필은 전파에 시간이 걸려 첫 시도가 거부될 수 있다.
  instance_id="$(aws ec2 run-instances --image-id "${ami_id}" --instance-type t3.small \
  --subnet-id "${subnet_id}" --associate-public-ip-address \
  --iam-instance-profile "Name=${PREFIX}-controller" \
  --instance-initiated-shutdown-behavior terminate \
  --credit-specification CpuCredits=standard \
  --metadata-options HttpTokens=required,HttpEndpoint=enabled \
  --block-device-mappings 'DeviceName=/dev/xvda,Ebs={VolumeSize=30,VolumeType=gp3,Encrypted=true,DeleteOnTermination=true}' \
  --user-data "file://${user_data}" \
  --tag-specifications "ResourceType=instance,Tags=[{Key=Name,Value=${PREFIX}-controller},{Key=FastPassRunId,Value=${run_id}},${TAGS_EC2}]" \
    "ResourceType=volume,Tags=[{Key=Name,Value=${PREFIX}-controller},${TAGS_EC2}]" \
  --query 'Instances[0].InstanceId' --output text)" && break
  [[ ${attempt} -lt 6 ]] || die '컨트롤러 EC2를 시작하지 못했습니다. 위 오류를 확인하세요.'
  sleep 10
done

cat <<DONE

==================================================================
 무인 부하 테스트를 시작했습니다. 이 창은 닫아도 됩니다.
   실행 ID      : ${run_id}
   컨트롤러 EC2 : ${instance_id}
   결과 위치    : s3://${results_bucket}/runs/${run_id}/
   진행 상태    : aws s3 cp s3://${results_bucket}/runs/${run_id}/status.json -
   최대 진행    : ${MAX_HOURS}시간 뒤 자동 철거, $((MAX_HOURS + 2))시간 뒤 킬스위치 강제 삭제
   즉시 중단    : bash destroy-now.sh
==================================================================
DONE
