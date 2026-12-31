#!/usr/bin/env bash
# fast-pass-auto.service의 ExecStopPost. 성공·실패·시간 초과와 무관하게 항상 실행된다.
# 1) 산출물·로그를 결과 버킷에 복사 2) terraform destroy 3) 남은 과금 자원은 킬스위치로 강제 삭제
# 4) 최종 상태 기록·알림 5) 컨트롤러 자신을 종료(EC2 terminate)
set -uo pipefail

export AWS_REGION AWS_DEFAULT_REGION AWS_PAGER='' HOME=/root
auto_dir=/opt/fast-pass-auto
repo="${auto_dir}/repo"
tf_dir="${repo}/infra/load-test"
state_dir="${auto_dir}/state"
results_prefix="s3://${RESULTS_BUCKET}/runs/${RUN_ID}"
log=/var/log/fast-pass-auto.log
exec >>"${log}" 2>&1
echo "===== [$(date -u +%FT%TZ)] TEARDOWN service_result=${SERVICE_RESULT:-unknown} exit=${EXIT_CODE:-?}/${EXIT_STATUS:-?}"

result="$(cat "${state_dir}/result" 2>/dev/null || true)"
last_phase="$(cat "${state_dir}/phase" 2>/dev/null || echo BOOT)"
if [[ "${result}" != SUCCEEDED ]]; then
  if [[ "${SERVICE_RESULT:-}" == timeout ]]; then result=TIMED_OUT; else result=FAILED; fi
fi

upload_log() { aws s3 cp "${log}" "${results_prefix}/controller.log" --only-show-errors || true; }
status() {
  local state="$1" detail="$2"
  jq -n --arg runId "${RUN_ID}" --arg state "${state}" --arg result "${result}" --arg failedPhase "${last_phase}" \
    --arg detail "${detail}" --arg updatedAt "$(date -u +%FT%TZ)" --arg gitSha "${GIT_SHA}" \
    '{runId:$runId, state:$state, result:$result, lastPhase:$failedPhase, detail:$detail, gitSha:$gitSha, updatedAt:$updatedAt}' \
    | aws s3 cp - "${results_prefix}/status.json" --content-type application/json --only-show-errors || true
}
status TEARING_DOWN 'copying artifacts and destroying the test environment'
upload_log

has_state=0
if [[ -f "${tf_dir}/terraform.tfstate" ]] && command -v terraform >/dev/null \
  && [[ "$(terraform -chdir="${tf_dir}" state list 2>/dev/null | wc -l)" -gt 0 ]]; then
  has_state=1
fi

# 1. 산출물 복사: 테스트 버킷(철거 대상) → 결과 버킷(보존)
if [[ ${has_state} -eq 1 ]]; then
  artifact_bucket="$(terraform -chdir="${tf_dir}" output -raw artifact_bucket_name 2>/dev/null || true)"
  if [[ -n "${artifact_bucket}" ]]; then
    for attempt in 1 2 3; do
      aws s3 sync "s3://${artifact_bucket}" "${results_prefix}/artifacts/" --only-show-errors && break
      sleep 15
    done
  fi
  terraform -chdir="${tf_dir}" output -json 2>/dev/null \
    | jq 'with_entries(select(.value.sensitive != true) | .value = .value.value)' \
    | aws s3 cp - "${results_prefix}/terraform-outputs.json" --only-show-errors || true
fi
# 1b. PostgreSQL 로그(느린 문장·락 대기·실행 계획) 보존: 인스턴스와 함께 사라지므로 철거 전에 복사
if [[ ${has_state} -eq 1 ]]; then
  db_id="$(terraform -chdir="${tf_dir}" output -raw database_identifier 2>/dev/null || true)"
  if [[ -n "${db_id}" ]]; then
    for log_file in $(aws rds describe-db-log-files --db-instance-identifier "${db_id}" \
      --query 'DescribeDBLogFiles[].LogFileName' --output text 2>/dev/null); do
      aws rds download-db-log-file-portion --db-instance-identifier "${db_id}" \
        --log-file-name "${log_file}" --starting-token 0 --output text 2>/dev/null \
        | gzip | aws s3 cp - "${results_prefix}/db-logs/$(basename "${log_file}").gz" --only-show-errors || true
    done
  fi
fi
for name in matrix.json execute.json generator.json published.json; do
  [[ -f "${state_dir}/${name}" ]] && aws s3 cp "${state_dir}/${name}" "${results_prefix}/${name}" --only-show-errors
done
upload_log

# 2. terraform destroy (최대 3회)
destroy_status=SKIPPED
if [[ ${has_state} -eq 1 ]]; then
  destroy_status=FAILED
  for attempt in 1 2 3; do
    echo "terraform destroy attempt ${attempt}"
    if terraform -chdir="${tf_dir}" destroy -input=false -auto-approve -lock-timeout=5m; then
      destroy_status=DESTROYED
      break
    fi
    sleep 60
  done
  aws s3 cp "${tf_dir}/terraform.tfstate" "s3://${RESULTS_BUCKET}/private/${RUN_ID}/terraform.tfstate" \
    --sse AES256 --only-show-errors || true
fi
upload_log

# 3. 확인: 남아 있는 과금 자원이 있으면 킬스위치로 강제 삭제 (컨트롤러 자신은 제외)
leftovers="$(aws resourcegroupstaggingapi get-resources --tag-filters Key=Project,Values=fast_pass \
  --resource-type-filters ec2:instance elasticloadbalancing:loadbalancer rds:db elasticache:replicationgroup \
  --query 'ResourceTagMappingList[].ResourceARN' --output json 2>/dev/null || echo '[]')"
self_id="$(TOKEN=$(curl -s -X PUT http://169.254.169.254/latest/api/token -H 'X-aws-ec2-metadata-token-ttl-seconds: 60') \
  && curl -s -H "X-aws-ec2-metadata-token: ${TOKEN}" http://169.254.169.254/latest/meta-data/instance-id)"
leftovers="$(jq -c --arg self "${self_id}" '[.[] | select(endswith("/" + $self) | not)]' <<<"${leftovers}")"
# 태깅 API는 이미 terminated된 EC2를 한동안 계속 보여 준다. 실제로 살아 있는 EC2만 남긴다.
live_instances="$(aws ec2 describe-instances --filters Name=tag:Project,Values=fast_pass \
  Name=instance-state-name,Values=pending,running,stopping,stopped \
  --query 'Reservations[].Instances[].InstanceId' --output json 2>/dev/null || echo '[]')"
leftovers="$(jq -c --argjson live "${live_instances}" --arg self "${self_id}" \
  '[.[] | select((contains(":instance/") | not) or ((split("/") | last) as $id | ($live | index($id)) != null and $id != $self))]' \
  <<<"${leftovers}")"
if [[ "$(jq length <<<"${leftovers}")" -gt 0 ]]; then
  echo "leftover tagged resources after destroy: ${leftovers}"
  aws lambda invoke --function-name fast-pass-auto-killswitch --invocation-type Event \
    --cli-binary-format raw-in-base64-out \
    --payload "{\"runId\":\"${RUN_ID}\",\"reason\":\"teardown-leftovers\",\"excludeInstanceIds\":[\"${self_id}\"]}" \
    /dev/null || true
fi

# 4. 최종 상태와 알림
detail="destroy=${destroy_status}; leftovers=$(jq length <<<"${leftovers}") (killswitch invoked if >0)"
status FINISHED "${detail}"
summary="FastPass 무인 부하 테스트 ${RUN_ID}: ${result} (마지막 단계 ${last_phase}). 환경 철거: ${destroy_status}. 결과: ${results_prefix}/"
echo "${summary}"
if [[ -n "${TOPIC_ARN:-}" ]]; then
  aws sns publish --topic-arn "${TOPIC_ARN}" --subject "FastPass load test ${result}" --message "${summary}" >/dev/null || true
fi
upload_log

# 5. 컨트롤러 종료 (instance-initiated-shutdown-behavior=terminate → EC2와 EBS 삭제)
/usr/sbin/shutdown -h +1 'fast-pass-auto finished'
exit 0
