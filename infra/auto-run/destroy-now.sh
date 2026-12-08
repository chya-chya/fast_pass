#!/usr/bin/env bash
# 진행 중인 무인 부하 테스트를 즉시 중단하고 과금 자원을 지운다. CloudShell에서 실행한다.
#   bash destroy-now.sh
# 컨트롤러가 살아 있으면 서비스를 멈춰 정상 철거(결과 복사 → terraform destroy)를 먼저 시도하고,
# 그와 별개로 킬스위치 Lambda를 바로 호출해 남은 EC2·ALB·RDS·Redis를 강제 삭제한다.
set -Eeuo pipefail
REGION="${REGION:-${AWS_REGION:-${AWS_DEFAULT_REGION:-ap-southeast-2}}}"
export AWS_REGION="${REGION}" AWS_DEFAULT_REGION="${REGION}" AWS_PAGER=''

controller="$(aws ec2 describe-instances \
  --filters Name=tag:Name,Values=fast-pass-auto-controller Name=instance-state-name,Values=running \
  --query 'Reservations[].Instances[].InstanceId' --output text)"
if [[ -n "${controller}" && "${1:-}" != '--force' ]]; then
  echo "컨트롤러 ${controller}에 정상 철거를 요청합니다 (결과 복사 후 destroy, 약 20~40분)."
  command_id="$(aws ssm send-command --instance-ids ${controller} --document-name AWS-RunShellScript \
    --parameters 'commands=["systemctl stop --no-block fast-pass-auto.service"]' \
    --query Command.CommandId --output text 2>/dev/null || true)"
  if [[ -n "${command_id}" ]]; then
    echo "요청 완료 (${command_id}). 즉시 강제 삭제하려면: bash destroy-now.sh --force"
    exit 0
  fi
  echo 'SSM으로 컨트롤러에 연결하지 못해 강제 삭제로 진행합니다.'
fi

aws lambda invoke --function-name fast-pass-auto-killswitch --cli-binary-format raw-in-base64-out \
  --payload '{"reason":"manual-destroy-now"}' /tmp/killswitch-result.json >/dev/null
jq . /tmp/killswitch-result.json
echo 'RDS·Redis 삭제는 5~10분 걸립니다. 남은 VPC·보안 그룹·IAM·S3 결과 버킷은 과금이 없어 그대로 둡니다.'
