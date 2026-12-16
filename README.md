# 🎫 Fast Pass (High-Performance Reservation System)

대규모 트래픽 환경에서도 **데이터 정합성**을 보장하며 안정적으로 좌석을 예약할 수 있는 **선착순 예약 시스템**입니다.  
콘서트 티켓팅, 수강 신경 등 경쟁이 치열한 예약 시나리오를 해결하기 위해 설계되었습니다.

---

## 🚀 Key Features

- **🔒 동시성 제어 (Concurrency Control)**
  - **1차 방어**: `Redis` Lua 스크립트로 좌석 상태를 원자적으로 선점하고, 캐시 MISS일 때만 분산 락(Redlock)으로 DB를 확인.
  - **2차 방어**: `PostgreSQL` 제약 조건으로 같은 좌석의 활성 예약이 두 건 이상 저장되지 않도록 보장.
- **⚡ 고성능 비동기 쓰기 전략 (Write-Back Strategy)**
  - 쓰기 지연 처리를 통한 처리량 극대화: 예약 요청 시 DB에 직접 Write 트랜잭션을 발생시키지 않고, Redis Queue에 우선 적재하여 DB의 I/O 부하를 분산.
  - 응답성 개선: 사용자에게는 예약 접수(Pending) 상태를 즉시 응답하여 UX를 개선하고, 백그라운드 워커가 순차적으로 DB에 영속화하는 아키텍처 구현.
  - 데이터 안정성 확보: Redis Streams consumer group으로 at-least-once 처리하고, 실패 메시지는 XAUTOCLAIM 재처리와 DLQ로 보존 ([큐 내구성 검증](docs/performance/QUEUE_DURABILITY.md)).
- **🛡 보안 (Security)**
  - `JWT` (Access Token) 기반 인증 시스템.
  - `Bcrypt`를 이용한 비밀번호 암호화.
- **📊 성능 중심 설계**
  - `K6`로 VU 모델과 도착률(RPS) 모델을 분리해 AWS 격리 환경에서 원격 검증 ([결과](docs/performance/PHASE12_RESULTS.md)).
  - Raw Query 및 인덱스 최적화를 통한 DB 성능 극대화.
---

## 🔄 Reservation Flow

대규모 트래픽 상황에서 데이터 정합성을 유지하기 위한 예약 프로세스 flow입니다. 
분산 락을 통한 동시성 제어와 Write-Back 전략을 통한 성능 최적화를 포함합니다.

```mermaid
sequenceDiagram
    actor User
    participant API as ReservationController
    participant Service as ReservationService
    participant Redis
    participant DB as Prisma(DB)

    User->>API: POST /reservations
    Note right of User: Body: { seatId }
    API->>Service: reserveSeat(userId, dto)

    rect rgb(240, 240, 240)
    Note over Service, Redis: [Step 1] Distributed Lock (Concurrency Control)
    Service->>Redis: Acquire Lock (locks:seats:{seatId})
    alt Lock Failed
        Redis-->>Service: Fail
        Service-->>API: Throw ConflictException
        API-->>User: 409 Conflict
    else Lock Acquired
        
        Note over Service, Redis: [Step 2] Cache-aside Validation
        Service->>Redis: GET seat:{seatId}:status

        alt Cache Hit & Status != AVAILABLE
            Redis-->>Service: Status (HELD/OCCUPIED)
            Service-->>API: Throw ConflictException
            API-->>User: 409 Conflict (Cache)
        else Cache Miss or Status == AVAILABLE
            
            opt Cache Miss
                Service->>DB: findUnique({ where: { id: seatId } })
                alt Seat Not Found
                    DB-->>Service: null
                    Service-->>API: Throw NotFoundException
                    API-->>User: 404 Not Found
                else Seat Found (Status != AVAILABLE)
                    DB-->>Service: Seat Data
                    Service->>Redis: SET seat:{seatId}:status = Status
                    Service-->>API: Throw ConflictException
                    API-->>User: 409 Conflict (DB)
                end
            end

            Note over Service, Redis: [Step 3] Write-Back Strategy
            Service->>Redis: XADD reservation stream (reservation ID + payload)
            Service->>Redis: SET seat:{seatId}:status = 'HELD' (TTL 600s)

            Note over Service, Redis: [Step 4] Release Lock
            Service->>Redis: Release Lock

            Service-->>API: Return Result (Status: PENDING)
            API-->>User: 201 Created (PENDING)
        end
    end
    end
```

---

## 🛠 Tech Stack

| Category         | Technology               |
| ---------------- | ------------------------ |
| **Framework**    | NestJS (Node.js)         |
| **Database**     | PostgreSQL, Prisma ORM   |
| **Cache / Lock** | Redis (ioredis, redlock) |
| **Testing**      | Jest, K6 (Load Testing)  |
| **Infra**        | Docker, Docker Compose   |
| **Language**     | TypeScript               |

---

## ⚙️ Installation & Running

### 1. Prerequisites

- Node.js (v18+)
- Docker & Docker Compose

### 2. Setup

```bash
# Repository Clone
git clone https://github.com/chya-chya/fast_pass.git
cd fast_pass

# Install Dependencies
npm install

# Environment Setup
# .env 파일을 생성하고 비밀키 등을 설정해야 합니다. (기본값은 docker-compose와 연동됨)
```

### 3. Run with Docker (Recommended)

DB(Postgres), Redis, App을 한 번에 실행합니다.

```bash
docker-compose up -d --build
```

- **API Server**: `http://localhost:3000`
- **Swagger API Docs**: `http://localhost:3000/api`

---

## 🧪 Testing

### Unit & E2E Test

```bash
# Unit Tests
npm run test

# E2E Tests
npm run test:e2e
```

### Load Test (K6)

대규모 트래픽 시뮬레이션을 위해 K6 스크립트가 준비되어 있습니다.

```bash
# K6 설치 (Mac)
brew install k6

# 전용 일회성 로컬 DB·Redis를 사용하는 서버인지 확인한 뒤 실행
BASE_URL=http://127.0.0.1:3000 \
TEST_ENVIRONMENT=local-disposable \
TEST_ENV_ID=local-k6-disposable \
TEST_DATABASE_ID=fast-pass-k6 \
TEST_REDIS_ID=fast-pass-k6 \
ALLOW_TEST_DATA_MUTATION=true \
K6_WEB_DASHBOARD=true \
k6 run k6/load-test.js
```

레거시 k6 스크립트는 루프백 주소와 명시적인 일회성 테스트 환경 식별자가 없으면 요청 전에 중단됩니다. 현재 원격 실행은 승인 플래그 유무와 관계없이 차단되며, 실제 원격 부하는 별도 승인 manifest 검증 경로가 마련된 뒤에만 허용됩니다. 공유 개발·스테이징·운영 DB나 Redis에는 실행하지 마세요.

---

## 📝 API Documentation

서버 실행 후 `/api` 경로로 접속하면 Swagger UI를 통해 명세를 확인할 수 있습니다.

- `Auth`: 회원가입, 로그인
- `Events`: 공연 이벤트 생성/조회
- `Performances`: 회차(일시) 및 좌석 자동 생성
- `Seats`: 좌석 상태 조회
- `Reservations`: 좌석 선점(Lock), 결제 확정(Confirm), 취소(Cancel)

---

## 📂 Project Structure

```text
src/
├── auth/           # 인증 (JWT, Passport)
├── common/         # 공통 모듈 (Filter, Interceptor, Redis)
├── event/          # 공연 이벤트 관리
├── performance/    # 공연 회차 관리
├── seat/           # 좌석 관리
├── reservation/    # 핵심 예약 로직 (Service, Queue, Scheduler)
└── prisma/         # DB 스키마 및 서비스
```

---

## 📈 Performance Results (Summary)

2026-12-15 AWS 격리 환경(앱 t3.small × 7, RDS db.t4g.micro, ElastiCache cache.t3.micro)에서 승인된 원격 부하 테스트 11개 Run을 모두 통과했습니다. 상세 표와 Run ID는 [12단계 결과 분석](docs/performance/PHASE12_RESULTS.md)에 있습니다.

- **처리량**: 100 RPS를 180초씩 3회 반복해 모두 통과(dropped 0, 예상 밖 오류 0). 100 RPS는 승인된 상한이며 측정된 한계가 아닙니다.
- **접수 지연**: 100 RPS 3회의 예약 접수 p95 중앙값 **17.55 ms** (범위 17.22–18.01 ms), p99 중앙값 39.14 ms.
- **정합성**: 요청 335,100건 중 접수 335,090건, 정상 충돌 10건. 큐 drain 후 접수 ID·처리 ID·DB 저장 ID가 모든 Run에서 일치했고 중복은 0건입니다.
- **지속성**: 65 RPS 60분 동안 234,001건 처리, 10분 구간별 접수 p95 16.93–17.27 ms. 같은 시간 DB CPU가 51%까지 올라 영속화 큐가 최대 2,197까지 쌓였다가 10.2초 만에 비워졌습니다.
- **한계**: 같은 조건의 기준선이 없어 개선율은 주장하지 않습니다.

---

**Author**: Suyeon Cha  
**Repository**: [https://github.com/chya-chya/fast_pass](https://github.com/chya-chya/fast_pass)
