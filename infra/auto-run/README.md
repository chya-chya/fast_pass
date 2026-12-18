# 12단계 무인 원격 부하 테스트 (새 AWS 계정)

새 AWS 계정에서 [12단계 원격 부하 테스트](../../docs/performance/EXECUTION_PROMPTS.md)를 사람 개입 없이 끝까지 실행하고, 결과를 보존한 뒤 과금 자원을 모두 철거합니다. 기존 [AWS 부하 테스트 환경](../load-test/README.md)과 승인·watchdog·감사·cleanup 경로를 그대로 쓰며, 맥북에서 하던 조작만 AWS 안의 임시 컨트롤러 EC2가 대신합니다.

## 실행 방법

1. 새 계정의 AWS 콘솔에 관리자 권한으로 로그인합니다. 스크립트는 CloudShell의 현재 리전을 그대로 씁니다. 시드니(ap-southeast-2)와 서울(ap-northeast-2)을 지원하며, 조직 정책으로 리전이 고정된 계정이면 그 리전에서 실행됩니다.
2. 상단의 CloudShell 아이콘을 눌러 터미널을 엽니다.
3. 다음 두 줄을 붙여 넣습니다. 알림 메일이 필요 없으면 `NOTIFY_EMAIL=...` 부분을 빼도 됩니다.

```sh
curl -fsSLO https://raw.githubusercontent.com/chya-chya/fast_pass/main/infra/auto-run/bootstrap.sh
NOTIFY_EMAIL=you@example.com bash bootstrap.sh
```

확정 부하를 바꾸려면 `STABLE_RPS=300 bash bootstrap.sh`처럼 실행합니다(기본 100, 100~1000 사이 20의 배수). 탐색 단계, 확정 50·75·100%, spike(65%→110%), soak(65%)와 요청 예산·VU 할당이 같은 비율로 커집니다. 다른 브랜치를 실행하려면 `GIT_REF`를 지정합니다.

마지막에 실행 ID와 결과 위치가 출력되면 CloudShell을 닫아도 됩니다. 알림 메일을 지정했다면 AWS가 보낸 구독 확인 메일의 **Confirm subscription** 을 한 번 눌러야 완료·실패 메일을 받습니다.

AWS 액세스 키는 만들거나 다른 곳에 전달할 필요가 없습니다. CloudShell의 로그인 세션만 사용합니다.

## 자동으로 진행되는 순서

컨트롤러 EC2(`t3.small`)가 다음을 순서대로 수행합니다. 각 단계는 `status.json`에 기록됩니다.

| 단계 | 내용 | 예상 시간 |
| --- | --- | --- |
| `INSTALL_TOOLS`, `NPM_INSTALL` | Docker·Terraform·Node 22 설치 | 5분 |
| `TERRAFORM_BASE` | VPC, ECR, 산출물 S3, RDS, Redis 생성 | 15~20분 |
| `BUILD_IMAGES` | 앱·러너 이미지를 빌드해 ECR에 digest로 고정 | 10분 |
| `TERRAFORM_APP_FLEET`, `WAIT_HEALTHY` | 앱 EC2 7대와 internal ALB, target 7개 healthy 대기 | 10분 |
| `START_GENERATOR` | `k6/manage-remote-generator start --execute` | 5분 |
| `PUBLISH_APPROVAL` | candidate-only 승인서 생성 → S3 버전 고정 게시 | 1분 |
| `VALIDATE` | `k6/run-remote validate`로 Gate·실사값·Run 행렬 확인 | 1분 |
| `EXECUTE` | `k6/execute-remote-session --execute`로 11개 Run 실행 | 약 2~6시간 |
| 철거 | 결과 복사 → `terraform destroy` → 컨트롤러 종료 | 15~30분 |

## 비용 안전장치

세 겹으로 겹쳐 있어서 앞 단계가 실패해도 다음 단계가 자원을 지웁니다.

1. **정상·오류 종료:** 컨트롤러는 systemd 서비스로 실행됩니다. 성공이든 오류든 서비스가 끝나면 `teardown.sh`가 항상 실행되어 결과를 복사하고 `terraform destroy`(최대 3회 재시도)를 한 뒤 컨트롤러를 종료합니다. 컨트롤러는 종료 시 EC2가 삭제되도록 설정되어 있습니다.
2. **시간 초과:** 서비스 최대 실행 시간(`MAX_HOURS`, 기본 10시간)이 지나면 systemd가 테스트를 강제로 멈추고 같은 철거를 실행합니다. 철거까지 멈추면 `MAX_HOURS + 1.5`시간에 컨트롤러가 스스로 꺼집니다. 부하 발생기도 자체 수명(`MAX_HOURS + 1`시간)이 지나면 스스로 종료됩니다.
3. **최종 킬스위치:** `MAX_HOURS + 2`시간에 EventBridge Scheduler가 Lambda를 한 번 호출해 `Project=fast_pass` 태그가 붙은 EC2·ALB·RDS·Redis·EIP를 Terraform과 무관하게 강제 삭제합니다. 철거 직후 남은 과금 자원이 발견될 때도 즉시 호출됩니다.

남는 것은 과금이 없거나 거의 없는 자원뿐입니다. 결과 S3 버킷, Lambda 1개, IAM 역할 3개, 기본 VPC가 여기에 해당합니다.

예상 비용은 실행 중 시간당 약 0.5달러(시드니 기준)이고, 앱 서버 unlimited 초과분이 1~2달러 더해질 수 있습니다. 정상 진행하면 총 2~4달러 수준이고, 모든 철거가 실패해 킬스위치까지 가는 최악의 경우에도 약 6달러입니다. RDS·Redis·EC2가 프리 티어 사용량에 포함되면 이보다 적게 나옵니다.

## 앱 서버 CPU 크레딧

새로 띄운 `t3.small`은 standard 모드에서 CPU 크레딧이 0부터 시작합니다. 그래서 watchdog가 첫 Run 직전에 `APP_CPU_CREDIT_LOW`로 실행을 거부합니다. 크레딧을 모으려면 앱 서버를 하루 가까이 켜 두어야 하고, 부하 중에는 몇십 분 만에 다시 바닥납니다. 그래서 무인 실행은 앱 서버를 **unlimited 모드**로 띄우고, 승인서의 크레딧 잔량 기준(`minimumCpuCreditBalance`)을 0으로 둡니다. unlimited 모드에서는 스로틀링이 없어 측정값이 크레딧 잔량에 좌우되지 않습니다. 기준선을 넘는 CPU 사용분은 vCPU 시간당 약 0.05달러가 추가로 청구되며, 이번 Run 구성에서는 1~2달러 이하로 예상합니다.

## 결과 확인

결과는 테스트 환경과 분리된 버킷 `s3://fast-pass-results-<계정ID>/runs/<실행ID>/`에 남고, 환경을 철거한 뒤에도 유지됩니다.

| 경로 | 내용 |
| --- | --- |
| `status.json` | 현재 단계 또는 최종 결과 (`SUCCEEDED`, `FAILED`, `TIMED_OUT`)와 철거 결과 |
| `controller.log` | 컨트롤러 전체 로그 (2분마다 갱신) |
| `artifacts/runs/summary/<RunID>/` | Run별 metadata·report·감사·cleanup·체크섬 |
| `artifacts/runs/raw/` | 압축 원본 시계열 |
| `artifacts/runs/qualification/` | 모든 Run이 끝났을 때의 `REMOTE_VERIFIED` 기록 |
| `remote-approval.json`, `matrix.json` | 사용한 승인서와 Run 행렬 |
| `killswitch-*.json` | 킬스위치가 지운 자원 (동작한 경우에만) |

CloudShell에서 진행 상태 보기:

```sh
aws s3 cp s3://fast-pass-results-$(aws sts get-caller-identity --query Account --output text)/runs/<실행ID>/status.json -
```

결과 전체 내려받기:

```sh
aws s3 sync s3://fast-pass-results-<계정ID>/runs/<실행ID>/ ./fast-pass-results/
```

## 즉시 중단

```sh
curl -fsSLO https://raw.githubusercontent.com/chya-chya/fast_pass/auto-load-test/infra/auto-run/destroy-now.sh
bash destroy-now.sh          # 정상 철거 요청 (결과 복사 후 destroy)
bash destroy-now.sh --force  # 결과 복사 없이 즉시 강제 삭제
```

## 승인 방식에 대해

12단계 원칙상 원격 부하는 승인 manifest가 있어야 실행됩니다. 무인 실행에서는 컨트롤러가 실사값으로 candidate-only 승인서를 만들고 승인자를 `chya-chya (unattended auto-run requested 2026-12-08)`로 기록합니다. 부하 상한·중단 기준은 [`remote-approval.example.json`](../../k6/remote/remote-approval.example.json)의 값을 그대로 쓰며, 이 승인은 2026-12-08 사용자의 무인 실행 요청을 근거로 합니다. 새 계정에는 기준선 이미지가 없으므로 결과는 후보 절대값만 보고하며 개선율은 계산하지 않습니다.

## 사전 조건과 실패하기 쉬운 지점

- EC2 On-Demand Standard vCPU 한도가 18개 이상이어야 합니다(앱 14 + 발생기 2 + 컨트롤러 2). 부족하면 `bootstrap.sh`가 20개로 증가 요청만 보내고 멈추므로, 승인 메일을 받은 뒤 다시 실행합니다.
- 계정이 `t3.small`, `c7i-flex.large`, `db.t4g.micro`, `cache.t3.micro`를 허용해야 합니다. 거부되면 해당 단계에서 실패하고 자동 철거됩니다. 원인은 `controller.log`에서 확인할 수 있습니다.
- 시작 직후 아무것도 만들기 전에 `t3.small`·`c7i-flex.large` 실행 권한(dry-run), RDS·ElastiCache·ALB 접근, 발생기 유형을 제공하는 AZ를 확인합니다. 조직 SCP 등으로 막혀 있으면 여기서 바로 멈춥니다.
- 시드니는 서울보다 시간당 단가가 10~20% 높고, 이전 서울 측정과는 네트워크 환경이 다르므로 수치를 직접 비교하지 않습니다.
- 같은 계정에서 두 번째 실행은 이전 실행의 EC2가 모두 정리된 뒤에만 시작됩니다.
