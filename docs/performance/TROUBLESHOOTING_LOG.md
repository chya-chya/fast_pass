# 12단계 원격 부하 테스트 트러블슈팅 기록

AWS 무인 실행(`infra/auto-run`)으로 12단계 부하 테스트를 돌리면서 만난 문제와 원인, 수정 내용을 시간 순서로 기록한다. 새 문제를 확인하면 이 문서 끝에 같은 형식으로 추가한다.

- 환경: 시드니 ap-southeast-2. t3.small 앱 서버 7대(PM2 worker 2개씩, 총 14개), c7i-flex.large 부하 발생기, RDS db.t4g.micro(PG16), ElastiCache cache.t3.micro, internal ALB.
- 결과 위치: `s3://fast-pass-results-<계정ID>/runs/<실행ID>/` (status.json, controller.log, artifacts/)
- 원인이 로그나 지표로 확인된 것은 **확인**, 근거가 정황뿐인 것은 **추정**으로 표시한다.

## 요약 표

| # | 실행 ID | 증상 | 원인 | 수정 |
|---|---|---|---|---|
| 1 | (계정 설정) | 서울 리전 EC2 호출 거부 | 새 계정의 Organization SCP가 서울 리전을 막음 (확인) | 시드니 리전 지원 추가 |
| 2 | auto-202612080724 | 첫 smoke 직전 `APP_CPU_CREDIT_LOW` | 새 t3 standard 인스턴스는 CPU 크레딧 0에서 시작 (확인) | 앱 서버 unlimited 모드, 최소 크레딧 0 |
| 3 | auto-202612090346 | `REQUEST_ATTEMPT_COUNT_MISMATCH` | smoke·consistency 시도 수를 capacity 전용 카운터로 셈 (확인) | 결과 카운터 합으로 계산 |
| 4 | auto-202612090647 | rps-explore에서 `WATCHDOG_INPUT_UNAVAILABLE` | 큐 메트릭 수집기 XINFO→XPENDING 경합 (추정) | 수집기 수정, 실패 원인 stderr 기록 |
| 5 | auto-202612100319 | preflight에서 pm2 exporter 503 | `pm2 jlist`가 1.5초 타임아웃을 넘김 (확인) | 백그라운드 폴링 캐시 |
| 6 | auto-202612100649 | vu-explore에서 RDS CloudWatch stale ×3 | CloudWatch 1분 지표가 2~4분 늦게 게시됨 (확인) | 최대 age 5분, 실행 후 5분 대기 |
| 7 | auto-202612100734 | smoke 전 preflight 실패 | 새 플릿의 CloudWatch 데이터가 아직 없음 (확인) | preflight 30초 간격 10회 재시도 |
| 8 | auto-202612110405 | soak에서 EC2 CPU stale ×3 | 2초 폴링 3회가 1분 캐시 하나를 연속으로 봄 (확인) | 실행 중 stale 3분 유예 |
| 9 | auto-202612110626 | soak 58분째 DB 프로브 타임아웃 ×3 | 바쁜 micro RDS에서 watchdog 자체 5초 타임아웃 초과 (확인) | 60초까지 직전 값 재사용 |
| 10 | auto-202612150322 | ALB 502 1건 | Node keepAliveTimeout 5초 < ALB idle 60초 (확인, **앱 버그**) | keepAliveTimeout 65초 |
| 11 | auto-202612150654 | 없음 | — | **11/11 PASS** (100 RPS 기준) |
| 12 | 로컬 측정 | 발생기 CPU 77~100% | watchdog이 자기 수집과 동시에 host 전체 CPU를 잼 (확인) | k6 프로세스 CPU만 측정 |
| 13 | auto-202612170651 | 300 RPS soak 75초 만에 `QUEUE_DEPTH_HIGH` | 처리율 저하, 원인 불명 | 진단 지표 추가 + soak 전 DB 정리 |
| 14 | auto-202612180425 | 300 RPS soak 7.5분 만에 `QUEUE_DEPTH_HIGH` | 좌석 동기화 쿼리가 쉬지 않고 실행되며 DB를 점유 (확인) | 클러스터 단위 5초 1회 + COUNT(*) |
| 15 | auto-202612210644 | soak 약 30분 만에 중단, 이후 정리 단계가 4시간 넘게 멈춘 듯 보임 | Seat 삭제 시 FK 검사가 Reservation 전체를 훑음, seatId 일반 인덱스 없음 (확인, **앱 스키마 문제**) | `Reservation(seatId)` 인덱스 추가 |
| 16 | auto-202612210644 | soak 약 30분 동안 1분 간격으로 큐가 1,000~2,000건씩 튀다가 마지막에 10,000건 초과 | 10분 지난 미결제 예약을 만료시키는 작업이 한 건씩 처리되어 부하를 못 따라감 (추정) | 만료 일괄 처리 + 인덱스 + 지표 (#18에서 효과 확인) |
| 17 | auto-202612220332 | 첫 smoke 직전 preflight 실패 `database migration does not match`, 테스트 0건 | 승인서의 기대 마이그레이션 ID가 예시 파일에 고정돼 새 마이그레이션 추가 후 불일치 (확인, **실행 도구 문제**) | 승인서 작성 시 저장소의 최신 마이그레이션을 자동 사용 |
| 18 | auto-202612240638 | 1~10 PASS, soak 약 29.6분 만에 `QUEUE_DEPTH_HIGH`(12,914) | 만료는 따라잡음. worker가 프로세스당 한 건씩 순차 처리(건당 약 48ms)라 시작부터 처리 여력의 약 67%를 쓰고, 데이터가 늘며 DB가 느려지자 처리량이 195/s 아래로 떨어짐 (추정, 근거 다수) | worker 동시 처리 시도 → #19 |
| 19 | auto-202612290330 | worker 3건 동시 처리 후 1~7 PASS, 08-confirm-100-2(300 RPS)에서 `QUEUE_DEPTH_HIGH`(10,085)·지연 기준 초과 | 동시 처리하자 단계별 시간이 2~10배 늘어 처리량이 오히려 줄었음. DB·Redis·앱 CPU는 포화 아님. 원인 미확인 | 기본값을 순차 처리로 되돌림 |
| 20 | auto-202612300336 | 순차 처리 + 앱 내부 지표. 1~10 PASS, soak 약 12분(141,531건) 만에 `QUEUE_DEPTH_HIGH` | 이벤트 루프(평균 15%)·DB 연결 대기(0.5ms)는 원인 아님 (확인). 예약 1건에 Redis 명령 약 20회가 순서대로 오가며 건당 시간 대부분을 차지 (확인). soak 6분째부터 처리율이 195→130~170/s로 떨어진 이유는 미확인 | Redis 왕복 줄이기 → #21 |
| 21 | auto-202612300659 | Redis 왕복 9→5회. 1~10 PASS, soak 약 13분(150,240건)에서 `QUEUE_DEPTH_HIGH` | 건당 시간은 44→43ms로 거의 그대로. claim만 7→4ms. 건당 대부분은 DB 트랜잭션 35ms인데 SQL 실행은 약 4.5ms (확인). 큐 폭주는 예약 만료 시작 시점과 겹침 (추정) | 결정 대기 |

## 상세

### 1. 서울 리전 EC2 호출 거부 (2026-12-08)
- 증상: 새 계정 CloudShell에서 bootstrap 실행 시 ap-northeast-2 EC2 API가 거부됨.
- 원인: 계정이 AWS Organization 소속이고 SCP가 서울 리전 EC2를 막고 시드니만 허용.
- 조치: 스크립트가 CloudShell의 현재 리전을 쓰도록 바꾸고, 권한 dry-run 사전 점검을 추가했다.

### 2. 첫 Run 직전 CPU 크레딧 부족 (auto-202612080724)
- 증상: 셋업과 철거는 정상, smoke 직전 watchdog이 `APP_CPU_CREDIT_LOW`로 중단.
- 원인: 새로 띄운 t3 standard 인스턴스는 크레딧이 0이다.
- 조치: 앱 서버를 unlimited 모드로 바꾸고 승인서 `minimumCpuCreditBalance=0` (커밋 d4858cd).

### 3. 시도 수 불일치 (auto-202612090346)
- 증상: smoke 1/1/1/1 정상인데 remote-audit가 `REQUEST_ATTEMPT_COUNT_MISMATCH`.
- 원인: smoke·consistency 시도 수를 capacity-vu 전용 `reservation_requests`로 셈.
- 조치: 결과 카운터 합으로 계산 (커밋 3023490).

### 4. 앱 worker 지표 수집 실패 (auto-202612090647)
- 증상: Run 1~3 PASS, rps-explore에서 `WATCHDOG_INPUT_UNAVAILABLE`(application_worker_metrics 3회).
- 원인(추정): 큐 메트릭 수집기의 XINFO→XPENDING 경합으로 `retry_scan_complete=0`. 로그 근거는 없었다.
- 조치: 수집기 수정, 이후 원인을 알 수 있게 watchdog 실패 사유를 stderr에 기록 (커밋 e2c3dad).

### 5. pm2 exporter 503 (auto-202612100319)
- 원인: `pm2 jlist`가 1.5초 타임아웃을 넘김.
- 조치: 백그라운드 폴링으로 캐시 (커밋 69f27a9).

### 6~8. CloudWatch 지표 지연 (auto-202612100649, auto-202612100734, auto-202612110405)
- 공통 원인: RDS·ElastiCache·EC2의 1분 datapoint가 시작 시각 기준으로 찍히고 2~4분 늦게 게시된다.
- 조치: 최대 age 5분과 실행 후 5분 대기 (3e439cc, f208171), preflight 30초×10회 재시도 (22f5bd0), 실행 중 stale 3분 유예와 15초 후 재조회, preflight는 엄격 유지 (15d4875).

### 9. DB 프로브 타임아웃 (auto-202612110626)
- 증상: soak 58분째 `pg_stat_database` 프로브 5초 타임아웃 3회로 중단. 요청 223,937건은 모두 저장.
- 원인: micro RDS가 바쁠 때 watchdog 자체 연결·쿼리가 늦어짐. 앱 쓰기는 정상.
- 조치: 프로브 실패 시 60초까지 직전 값 재사용 (b59c8e1).

### 10. ALB 502 (auto-202612150322) — 실제 앱 버그
- 증상: vu-explore에서 ALB가 1ms 만에 502 1건 (`HTTPCode_ELB_502=1`, target 5xx 0).
- 원인: Node 기본 keepAliveTimeout 5초가 ALB idle timeout 60초보다 짧아, ALB가 이미 닫힌 연결을 재사용.
- 조치: `src/main.ts` keepAliveTimeout 65초, headersTimeout 66초 (81968f7).

### 11. 100 RPS 기준 11/11 PASS (auto-202612150654)
- REMOTE_VERIFIED. ALB 502·target 5xx 0, soak 234,001건 전부 저장.

### 12. 부하 발생기 CPU 과대 측정 (2026-12-17 로컬 측정)
- 증상: 기록상 발생기 CPU 77~100%, smoke 1건에서도 82%.
- 원인: watchdog이 host 전체 `/proc/stat`를 250ms 동안, 자기 수집 burst와 동시에 측정. 실제 k6는 100 RPS에서 2 vCPU의 약 6%였다.
- 조치: k6 PID의 CPU만 직전 샘플 대비로 측정, host CPU는 참고값으로만 기록 (PR #7).

### 13. 300 RPS soak 큐 적체 1차 (auto-202612170651)
- 증상: 10/11 PASS(300 RPS 확정 p95 약 20ms). soak(195 RPS)가 75초 만에 큐 11,156건으로 중단. 14,730건은 모두 저장.
- 관찰: 자원은 포화가 아니었다(앱 CPU 16%, Redis 6%, RDS 지연 약 1ms). worker 처리율이 부하 중 55/s로, 확정 Run의 300/s보다 크게 낮았다. 요청이 없을 때도 DB CPU가 37~54%였다.
- 당시 추정: 77만 좌석 적재 직후 autovacuum·캐시 부족. 로컬에서 좌석 수만 늘렸을 때는 재현되지 않았다.
- 조치: worker 단계별 지표, DB 대기 이벤트·autovacuum 샘플링, pg_stat_statements, soak 전 VACUUM ANALYZE와 autovacuum 대기 (PR #8).

### 14. 300 RPS soak 큐 적체 2차 — 좌석 동기화 쿼리 (auto-202612180425)
- 증상: 1~10번 PASS, soak가 약 7.5분(87,222건, 모두 저장) 만에 큐 10,600건으로 중단. 철거 정상.
- 근거 (pg_stat_statements, soak 구간):
  - 좌석 동기화 `groupBy COUNT(id)`: 301회, 평균 1,053ms, 합계 317초
  - 이어지는 `Performance` UPDATE: 301회, 평균 268ms
  - worker의 예약 INSERT 평균 7.5ms, 좌석 UPDATE 평균 4.5ms
  - 세션 대기는 `CPU:running`이 가장 많았고, 병렬 쿼리 대기(`IPC:ParallelFinish`, `BgWorkerShutdown`)도 보였다.
  - 요청이 없을 때 DB CPU 48~51%.
- 원인 (확인):
  1. 동기화는 5초 `@Interval`인데 worker 14개가 모두 같은 타이머를 돌린다. 분산 락은 동시 실행만 막기 때문에, 앞 실행이 끝나는 즉시 다른 worker가 이어서 실행했다. 11분 동안 301회, 약 2.2초마다 한 번씩 쉬지 않고 돌았다.
  2. Prisma `_count: { id: true }`는 `COUNT("id")`를 만든다. id는 `(performanceId, status)` 인덱스에 없어서 Seat 테이블 전체를 읽는다. 로컬 측정에서 77만 좌석 기준 7,879 페이지(약 61MB)를 읽었고, `COUNT(*)`는 인덱스만 읽어 682 페이지였다. RDS micro는 여유 메모리가 약 90MB라 매번 디스크를 읽었을 가능성이 크다.
  3. 확정 Run은 좌석 수가 적어서 이 쿼리가 가벼웠다. 그래서 soak에서만 드러났다.
- 조치:
  - 동기화를 클러스터 전체에서 5초에 한 번만 실행 (Redis `SET NX PX 5000` 슬롯 + 기존 락).
  - `COUNT(*)`(`_count: { _all: true }`)로 바꿔 인덱스만 읽게 함.
  - 값이 바뀐 공연만 UPDATE.
- 함께 발견한 기록 누락: worker 단계 히스토그램과 DB 정리 결과가 결과 파일에 남지 않았다. 원격 audit이 server-metrics를 watchdog 요약만으로 만들기 때문이었다. watchdog이 첫·마지막 앱 지표로 단계 히스토그램을 계산하고, db-settle 결과를 `server-metrics.database.settle`에 넣도록 수정했다.
- DB 정리 단계(PR #8)의 효과는 이 누락 때문에 이번 실행으로는 확인하지 못했다.

### 15. soak 후 정리 단계 4시간 정체 — Reservation.seatId 인덱스 없음 (auto-202612210644)
- 증상: 1~10번 PASS. soak는 약 30분 동안 버텼다. 큐는 대부분 한 자릿수에서 수십 건이었지만 가끔 수천 건까지 튀었고, 마지막에 10,367건으로 중단됐다(soak 진단은 결과 파일이 나온 뒤 추가 예정). 그런데 중단 후 4시간이 지나도 실행이 끝나지 않았다.
- 근거:
  - 발생기의 `cleanup.mjs`가 3시간 56분째 실행 중이었다.
  - `pg_stat_activity`에서 정리 트랜잭션 하나가 3시간 57분째 열려 있었고, `DELETE FROM "Seat" WHERE id = ANY(...)`를 청크 단위로 계속 실행하고 있었다(청크 하나에 약 20초). 앱의 만료 처리 UPDATE는 이 트랜잭션에 막혀 같은 시간 동안 대기했다.
- 원인 (확인):
  - Seat 행을 지우면 PostgreSQL이 `Reservation.seatId` 외래 키를 검사한다. 이 검사는 `seatId`로 Reservation을 찾는다.
  - `seatId` 인덱스는 `Reservation_active_seat_key` 하나뿐인데, `status IN ('PENDING','CONFIRMED')` 조건이 붙은 부분 인덱스다. FK 검사 쿼리에는 이 조건이 없어서 부분 인덱스를 쓸 수 없다. 원래 있던 일반 unique 인덱스는 재예매 기능(2026-10) 때 지웠다.
  - 그래서 좌석 하나를 지울 때마다 Reservation 테이블 전체를 훑었다. 77만 좌석이면 77만 번이다.
  - 로컬 측정(예약 3.6만 건): 좌석 1,000개 삭제의 FK 검사가 인덱스 없이 2,495ms, 인덱스를 추가하면 5ms였다.
- 영향: 부하 테스트 정리뿐 아니라 실제 서비스에서도 좌석이나 공연을 지울 때 같은 일이 생긴다. 앞선 soak 중단 실행(#14)에서 중단 후 끝날 때까지 1시간 40분이 걸린 것도 같은 원인으로 보인다(추정).
- 조치: `Reservation(seatId)` 일반 인덱스를 추가했다(`CREATE INDEX CONCURRENTLY`, 마이그레이션 20261221130000).

### 16. 300 RPS soak 큐 스파이크 — 예약 만료 작업 (auto-202612210644, 추정)
- #14 수정 효과 (pg_stat_statements, soak 시작부터 약 6시간):
  - 좌석 동기화 `COUNT(*)`: 3,959회, 약 5.4초에 한 번. 클러스터 단위 5초 제한이 동작했다. 평균 356ms로 이전 1,053ms보다 줄었지만 여전히 가볍지 않다.
  - worker 예약 INSERT 평균 2.07ms(이전 7.5ms), 좌석 UPDATE 1.64ms(이전 4.5ms).
  - soak는 7.5분에서 약 30분으로 늘었고, 그동안 약 35만 6천 건을 처리했다.
- 증상: 큐는 평소 한 자릿수에서 수십 건이었지만, 08:45 무렵부터 약 1분 간격으로 1,000~1,700건씩 튀었다가 수 초 안에 빠졌다. 튈 때는 watchdog 샘플 간격도 2초에서 8초로 벌어졌다. 08:53부터는 큐가 빠지지 않고 초당 약 200건씩 늘어 08:55에 10,630건으로 중단됐다.
- 근거:
  - 같은 기간 예약 상태 UPDATE 55,085건과 좌석 UPDATE 55,079건이 따로 있었다. 이는 10분 지난 PENDING 예약을 CANCELLED로 바꾸고 좌석을 AVAILABLE로 되돌리는 만료 작업(`expireOverdueReservations`, 매분 실행)이다.
  - soak의 예약은 결제하지 않으므로, 시작 10분 뒤부터는 초당 195건씩 만료 대상이 생긴다. 만료 작업은 한 워커가 한 건씩 트랜잭션으로 처리한다. 20분 동안 55,085건이면 초당 약 46건으로, 생기는 속도(195건)를 따라가지 못한다.
  - 100 RPS 기준 soak(65 RPS)는 만료가 분당 약 3,900건이라 통과했다.
- 원인(추정): 매분 만료 작업이 시작될 때 대상 조회와 연속 UPDATE가 worker 트랜잭션과 DB를 두고 경쟁했다. 처리하지 못한 만료가 쌓이면서 경쟁이 계속돼 결국 worker 처리율이 무너졌다. 만료 작업의 실행 시간과 건수를 직접 기록하지 않아 확정하지는 못했다.
- 조치 (2026-12-22, 사용자 결정):
  - 만료를 500건씩 한 문장으로 처리한다. 만료 대상 조회, 좌석 AVAILABLE 복구, 예약 CANCELLED를 한 번에 하고 `FOR UPDATE SKIP LOCKED`로 worker와 겹치지 않게 했다. 좌석이 HELD가 아닌 예약은 예전처럼 그대로 둔다. Redis 좌석 캐시는 pipeline으로 한 번에 갱신한다.
  - `Reservation(status, reservedAt)` 인덱스 추가 (마이그레이션 20261222040000).
  - 만료 실행 시간(`reservation_expiration_run_seconds`)과 건수(`reservation_expiration_run_rows`) 지표를 추가하고 soak 결과의 `app.summary.expirationRuns`에 남긴다.
  - 로컬 측정: 만료 대상 35,000건을 3.5초에 처리(초당 약 1만 건). 최근 예약 315건은 그대로 PENDING으로 남는 것도 확인했다.

### 17. 마이그레이션 ID 불일치로 테스트 시작 전 중단 (auto-202612220332)
- 증상: #16 수정본으로 실행했지만 04:00Z EXECUTE 시작 직후 첫 smoke의 preflight에서 거부됐다. 테스트 요청은 0건이고 04:08Z에 철거가 끝났다(잔여 자원 0).
- 근거: 컨트롤러 로그의 `remote runner rejected: SSM command ... Failed`, 해당 SSM 명령 출력의 `preflight rejected: database migration does not match`.
- 원인 (확인):
  - preflight는 앱 `/health`가 알려주는 DB의 마지막 마이그레이션 이름이 승인서의 `expectedMigrationId`와 같은지 확인한다.
  - 무인 실행이 만드는 승인서는 이 값을 `k6/remote/remote-approval.example.json`에서 그대로 복사했고, 거기에 `20261012090000_remote_test_tracking`이 고정돼 있었다.
  - #15, #16에서 마이그레이션 두 개(20261221130000, 20261222040000)를 추가했으므로 DB는 `20261222040000_reservation_expiration_index`를 보고했다. 앱과 마이그레이션은 정상 적용됐다.
  - 같은 브랜치의 auto-202612210644는 #15 마이그레이션보다 먼저 시작해서 이 문제를 겪지 않았다.
- 조치: 승인서 작성 도구가 `prisma/migrations`의 가장 최근 폴더 이름을 `expectedMigrationId`로 넣도록 바꿨다. 앱 이미지가 같은 체크아웃에서 빌드되므로 항상 일치한다. 예시 파일 값도 갱신하고 테스트를 추가했다.

### 18. 300 RPS soak 3차 — 만료는 해결, worker 순차 처리 한계 (auto-202612240638)
- 결과: 1~10번 PASS. soak(195 RPS)는 29.6분, 346,882건에서 큐 12,914건으로 중단됐다. 요청은 모두 저장됐고(시도·수락·처리·저장 346,882건 일치) 철거도 정상(잔여 0)이다. #16 전(약 30분)과 중단 시점이 거의 같다.
- #16 수정 효과 (확인):
  - 만료 작업 32회 실행, 220,909건 처리, 총 259초. 중단 시점까지 만료 대상이 약 23만 건이었으므로 거의 따라잡았다(이전에는 초당 46건).
  - 만료 한 배치(500건) 평균 461ms, 466배치.
- 측정값:
  - worker 단계 시간(건당 평균): Redis claim 4.0ms, DB 트랜잭션 42.2ms(p50 25ms 이하, p99 1초 이하), 마무리 2.2ms. 합계 약 48ms.
  - 같은 트랜잭션 안 SQL 실행 시간 합은 약 6.3ms다(INSERT 3.3, 좌석 UPDATE 2.0, 좌석 SELECT 0.57, 예약 SELECT 0.34). 나머지 약 36ms는 DB 밖(앱과 DB 사이 왕복, Prisma, 앱 이벤트 루프)이다. DB 세션 대기도 `Client:ClientRead`(DB가 앱 응답을 기다림) 2,251회로 `CPU:running` 2,109회보다 많았다. 앱 이벤트 루프 지연 최대 184ms.
  - 좌석 동기화 COUNT(*)는 311회(약 5.7초에 1회), 평균 883ms로 #16 때(356ms)보다 느려졌다.
  - RDS(CloudWatch, 5분 평균): CPU 28% → 53%, ReadIOPS 1 → 437(최대 809), 여유 메모리 약 83~105MB. 디스크 지연은 약 1ms, gp2 BurstBalance는 88% 이상으로 디스크 한도는 아니다.
- 원인 (추정, 위 측정 근거):
  - 앱의 큐 worker는 프로세스마다 메시지를 한 번에 하나씩 순차로 처리한다(100ms마다 최대 50건, 건마다 트랜잭션 하나). 건당 약 48ms면 14개 프로세스 합계 최대 약 290건/초이고, soak 195건/초는 시작부터 그 67%를 쓴다.
  - soak가 진행되며 Reservation 테이블과 인덱스가 커지고 DB 메모리(약 1GB 인스턴스, 여유 100MB 안팎)에 다 들어가지 않아 디스크 읽기가 늘고 DB CPU도 올랐다. 그만큼 건당 시간이 늘어 약 30분 무렵 처리량이 유입량 아래로 내려가자 큐가 계속 쌓였다.
  - 큐 깊이 시계열과 시점별 처리량은 결과 파일에 없어 넘어가는 시점을 정확히 확정하지는 못했다.
- 다음 조치 후보 (사용자 결정 대기): worker가 프로세스마다 메시지 여러 건(예: DB 연결 수 4에 맞춰 4건)을 동시에 처리하도록 바꾸기, soak 부하를 확정된 한계에 맞게 낮추기, DB 인스턴스 키우기.

### 19. worker 동시 처리가 오히려 처리량을 낮춤 (auto-202612290330)
- 변경: #18에 따라 앱 프로세스마다 큐 메시지를 최대 3건 동시에 처리하게 했다(DB 연결 4개 중 1개 여유).
- 결과: 1~7번 PASS. 300 RPS 확정 두 번째 Run(08-confirm-100-2)에서 큐가 10,085건을 넘어 중단됐고 지연 기준도 넘었다. soak까지 가지 못했다. 철거 정상(잔여 0).
- 측정값 (300 RPS 확정 Run, 건당 평균):

  | Run | claim (Redis) | DB 트랜잭션 | 마무리 (Redis) | 최대 큐 |
  |---|---|---|---|---|
  | #18 실행 08 (순차) | 3ms | 13ms | 1ms | 53 |
  | 이번 07 (3건 동시) | 5ms | 26ms | 3ms | 143 |
  | 이번 08 (3건 동시) | 36ms | 56ms | 18ms | 10,085 |

  - 이번 08 Run의 최대값: DB CPU 51%, 앱 CPU 41%, 이벤트 루프 지연 45ms, DB 연결 50개.
  - Redis(CloudWatch, 2분 최대): 엔진 CPU 최대 26%, 연결 20개로 일정.
- 해석:
  - Redis만 쓰는 claim·마무리 단계까지 7~18배 느려졌는데 Redis 서버는 한가했다. 그래서 느려진 곳은 서버가 아니라 앱 프로세스 쪽(같은 Redis 연결·Prisma 엔진·이벤트 루프를 세 작업이 나눠 쓰는 부분)으로 보인다(추정).
  - #18에서 "DB 밖 36ms는 기다리는 시간이라 동시 처리로 숨길 수 있다"고 본 가정이 틀렸을 가능성이 크다. 그 시간의 상당 부분이 프로세스 안에서 순서대로 처리되는 일이라면 동시에 돌려도 처리량이 늘지 않는다.
  - 결과 파일에 프로세스별 Redis 왕복 시간, Prisma 연결 대기, 이벤트 루프 사용률이 없어 확정하지 못했다.
- 조치: 기본값을 순차 처리(1)로 되돌렸다. 동시 처리 코드는 `RESERVATION_QUEUE_CONCURRENCY`로 켤 수 있게 남겼다. 다음 방향은 사용자 결정 대기.

### 20. 앱 내부 지표로 본 worker 시간 — Redis 왕복 횟수 (auto-202612300336)
- 변경: 순차 처리(기본값) 그대로, 앱 내부 지표(Redis 명령별 왕복 시간, DB 연결 대기, 이벤트 루프 사용률)와 30초 간격 큐 시계열을 켰다.
- 결과: 1~10번 PASS(300 RPS 확정 3회, spike 포함). soak는 약 12분, 141,531건에서 큐 9,406건을 넘겨 중단됐다(요청은 모두 저장, 철거 정상).
- 큐 시계열 (30초 간격):
  - 05:04~05:10(soak 첫 6분): 처리율 초당 195건으로 유입과 같고 큐는 한 자릿수.
  - 05:10 이후: 처리율이 초당 130~177건으로 떨어지며 큐가 늘기 시작해 05:16에 9,406건.
  - 예약 만료(10분 뒤 시작)보다 먼저 떨어졌으므로 만료 작업이 계기는 아니다.
- 앱 내부 지표 (soak 전체):
  - 이벤트 루프 사용률 평균 15%, p95 40% 이하 → 앱 프로세스가 바빠서 느린 것은 아니다 (확인).
  - DB 연결 대기 평균 0.5ms → 연결 풀 부족도 아니다 (확인).
  - worker 단계 평균: claim 7ms, DB 트랜잭션 33ms, 마무리 4ms (합계 약 44ms).
  - Redis 명령 수: eval 121만 회, 기타(hset·hincrby 등) 136만 회, xautoclaim·xreadgroup 각 20만 회, get 13만 회. 처리한 예약 13만 1천 건 기준으로 예약 1건당 약 20회다(요청 수신과 worker 처리를 합한 수).
  - 명령별 평균 왕복: eval 2.9ms, 기타 1.5ms, xautoclaim 1.3ms, xreadgroup 1.2ms, get 1.2ms.
- 해석:
  - 1건 처리에 Redis 왕복이 순서대로 여러 번(claim 소유권 확인, 처리 시작 기록, 트랜잭션 안 소유권 재확인, 성공 기록 등) 들어가고, 한 번에 1~3ms씩 걸려 건당 시간의 대부분을 차지한다 (확인).
  - 이 때문에 프로세스 14개의 처리 한도가 초당 300건 안팎에 머물러, 195건/초 soak에서 여유가 적다.
  - 6분째부터 처리율이 떨어진 직접적인 계기는 이번 지표로도 확정하지 못했다(시점별 Redis 왕복 시간은 남지 않음).
- 다음 조치 후보 (사용자 결정 대기): worker 1건당 Redis 왕복을 줄이기(여러 Lua 호출을 하나로 합치고 트랜잭션 안 중복 확인 제거).

### 21. Redis 왕복 줄이기 효과와 남은 병목 (auto-202612300659)
- 변경: worker 성공 경로 Redis 왕복 9회 → 5회(가져오기·완료 여부 확인 통합, 성공 기록 뒤 확인·완료·ack 통합). 트랜잭션 안 소유권 확인은 유지.
- 결과: 1~10번 PASS. soak는 약 13분, 150,240건에서 큐 9,061건으로 중단(요청 모두 저장, 철거 정상). #20(12분, 141,531건)과 거의 같다.
- worker 단계 평균 (#20 → #21): claim 7 → 4ms, DB 트랜잭션 33 → 35ms, 마무리 4 → 4ms. 합계 44 → 43ms. 기대한 6~9ms보다 훨씬 작다.
  - 예상이 빗나간 이유: 이전에 "예약 1건당 Redis 약 20회"로 센 수의 대부분이 요청 수신 쪽 호출이었고, worker 쪽 왕복은 이미 건당 시간의 작은 부분이었다.
- 남은 병목 (확인):
  - DB 트랜잭션 35ms 가운데 SQL 실행은 약 4.5ms(INSERT 2.3, 좌석 UPDATE 1.5, SELECT 0.4·0.2, BEGIN/COMMIT 0.03)다. 나머지 약 30ms는 SQL 밖에서 쓰인다.
  - DB 세션 대기는 `Client:ClientRead`(DB가 앱 요청을 기다림) 1,010회로 `CPU:running` 829회보다 많다. 이벤트 루프 사용률 13%, DB 연결 대기 0.7ms라 앱이 바쁘거나 연결이 모자란 것은 아니다.
  - 따라서 Prisma 대화형 트랜잭션(문장마다 앱↔DB 왕복, Prisma 내부 처리)이 건당 시간의 대부분이다 (추정, 문장별 왕복 시간은 따로 재지 않음).
- 큐 흐름 (30초 간격):
  - soak 08:22 시작. 08:27~08:29에 큐가 141 → 2,187건까지 튀었다가 회복(이때 처리율 초당 289건까지 올라감).
  - 08:32부터 처리율이 초당 100~150건으로 떨어지며 폭주. 08:32는 soak 첫 예약이 10분을 넘겨 만료가 시작되는 시점이다. 08:27~08:29 스파이크도 직전 spike Run 예약의 만료 시점과 맞는다 (추정).
  - 만료 작업: 14회, 25,388건, 배치(500건) 평균 636ms. 좌석 동기화 COUNT 평균 595ms.
- 다음 조치 후보 (사용자 결정 대기): worker DB 쓰기를 문장 하나(좌석 확인·변경·예약 생성을 한 SQL)로 줄여 트랜잭션 왕복을 줄이기, 만료 작업과 worker의 간섭 줄이기(배치 크기·간격 조정).
