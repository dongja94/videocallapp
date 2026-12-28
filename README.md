# 영상통화 앱 (Android + PC + 웹 + 시그널링 서버)

WebRTC 기반 다자간 음성/영상통화와 채팅. 가입자 아이디로 친구를 추가하고 1:1 또는 단체 대화방에서 메시지, 음성통화, 영상통화를 합니다.
화상회의처럼 회의방을 만들고 링크(`https://chat.begentgroup.com/m/abc-defg-hij`)를 보내면, 받은 사람은 계정이 없어도 이름만 입력하고 브라우저에서 바로 참여합니다.
같은 계정으로 휴대폰, PC 앱, 브라우저에 동시에 접속할 수 있습니다.
음성과 영상은 기기끼리 P2P(메시 방식: 참가자마다 서로 직접 연결)로 오가고, 서버는 메시지 저장과 연결 정보(SDP/ICE) 중계만 합니다.

```
android/     Android 앱 (Kotlin, Jetpack Compose, WebRTC)
desktop/     Windows PC 앱 (Electron). 트레이에 상주하며 전화/메시지 알림. 화면은 서버의 웹 클라이언트를 띄운다
server/      Node.js 서버 (회원가입/로그인 API + 시그널링) + 웹 클라이언트(server/public: 브라우저와 PC 앱이 함께 씀)
deploy/      운영 서버(chat.begentgroup.com) 배포 설정 (docker-compose, nginx)
docker-compose.yml, turnserver.conf, .env.example   TURN 포함 범용 배포 예시
```

## 운영 서버: https://chat.begentgroup.com

| 항목 | 내용 |
|---|---|
| 서버 | `ssh guest` (Ubuntu 22.04, 사설 IP 192.168.0.24, 공유기에서 80/443 포워딩) |
| 서비스 | Docker 컨테이너 `videocall` (`/opt/videocall/deploy/docker-compose.yml`), `127.0.0.1:8090`에만 공개 |
| TURN | Docker 컨테이너 `coturn` (host 네트워크). 3478 TCP/UDP, 중계 49160-49200/UDP. 공유기와 ufw에서 포트 개방 |
| 비밀값 | `/opt/videocall/deploy/.env` (root만 읽기 가능): `TURN_SECRET`, `PUBLIC_IP`, `PRIVATE_IP`, `FCM_SERVICE_ACCOUNT_B64`(푸시용 Firebase 서비스 계정 키), `SSO_CLIENT_ID`/`SSO_CLIENT_SECRET`/`SSO_WEBHOOK_SECRET`(Begent 계정 로그인) |
| 로그인 | Begent 계정(SSO, https://sso.begentgroup.com). client `videocall`, redirect `https://chat.begentgroup.com/auth/sso/callback`(웹/PC)와 `videocall://oauth/callback`(Android), 웹훅 `/auth/sso/webhook` |
| IP 자동 반영 | systemd 타이머 `videocall-ip.timer`가 5분마다 `update-ip.sh` 실행. 공인 IP나 사설 IP가 바뀌면 `.env`를 갱신하고 coturn을 다시 만듦. coturn이 꺼져 있으면 다시 켬. 로그: `journalctl -t videocall-ip` |
| nginx | `/etc/nginx/sites-available/chat.begentgroup.com`: 443 TLS 처리 후 8090으로 전달, 80은 https로 리다이렉트 |
| 인증서 | Let's Encrypt (certbot webroot `/var/www/chat.begentgroup.com`), 자동 갱신 후 nginx reload |
| DB | SQLite, Docker 볼륨 `deploy_videocall-data` 안의 `/data/videocall.db` |
| 로그 | `sudo docker logs -f videocall`, `sudo docker logs -f coturn` |

서버 코드를 고친 뒤 다시 배포하는 방법:

```bash
# 로컬(프로젝트 루트)에서
tar -cz --exclude=node_modules --exclude=data --exclude=test server deploy | ssh guest 'sudo tar -xz -C /opt/videocall'
ssh guest 'cd /opt/videocall/deploy && sudo docker compose up -d --build'
```

### API

| 메서드 | 경로 | 내용 |
|---|---|---|
| GET | `/api/auth/config` | `{sso:{enabled, issuer, clientId, accountUrl, appRedirect}}` 로그인 방식 |
| GET | `/auth/sso/start?return=` | (웹/PC) Begent 계정 로그인 시작. SSO 를 거쳐 `/auth/sso/callback` → `<return>#sso=<1회용 코드>` 로 돌아옴 |
| POST | `/api/auth/sso/ticket` | `{ticket}` (웹/PC) 1회용 코드 → `{token, user}` 또는 처음이면 `{needLink, linkToken, profile}` |
| POST | `/api/auth/sso/exchange` | `{code, code_verifier, redirect_uri}` (Android) SSO 코드 교환. 응답은 ticket 과 같음 |
| POST | `/api/auth/sso/link` | `{linkToken, mode:'existing', userId, password}` 기존 계정 연결 / `{linkToken, mode:'new'}` 새로 시작 → `{token, user}` |
| POST | `/auth/sso/webhook` | SSO 웹훅(서명 검증). `user.deleted` 면 그 계정의 로그인을 모두 해제하고 연결을 끊음 |
| POST | `/api/signup` | `{userId, password, name}` → `{token, user}`. SSO 를 쓰면 410 (Begent 계정으로 가입) |
| POST | `/api/login` | `{userId, password}` → `{token, user}`. 예전 앱 호환용 (아직 연결하지 않은 계정) |
| POST | `/api/logout` | 헤더 `Authorization: Bearer <token>` |
| GET | `/api/me` | → `{user}` |
| POST | `/api/me` | `{name?, searchable?}` → `{user}` 표시 이름 변경(친구와 대화 상대에게 `profile` 이벤트와 갱신된 방 정보를 보냄), 사용자 검색에 나올지 설정(기본 `true`) |
| POST | `/api/me/password` | `{currentPassword, newPassword}` 비밀번호 변경(SSO 미사용 서버용). 지금 기기의 로그인만 남기고 다른 기기는 로그아웃 |
| GET | `/api/users/search?q=` | 친구 추가용 사용자 검색 → `{users:[{id, name, contact}]}`. 아이디 앞부분이나 이름 일부, 2자 이상, 최대 20명. 손님, 검색을 끈 사용자, 나 자신은 나오지 않음 (검색을 꺼도 정확한 아이디로는 추가 가능) |
| GET / POST | `/api/contacts` | 친구 목록 `[{id, name, alias, online}]` / `{userId}`로 친구 추가 |
| POST | `/api/contacts/:id` | `{alias}` 친구 별명 변경(나에게만 보임, 1~20자, 빈 문자열이면 지움). 이름 없는 방은 별명으로 표시되므로 그 친구와 함께 있는 방 정보를 다시 보냄 |
| DELETE | `/api/contacts/:id` | 친구 삭제 |
| GET / POST | `/api/rooms` | 내 대화방 목록 / `{members:[id...], name?, group?}`로 방 만들기(1:1 방은 같은 상대면 기존 방 재사용) |
| GET | `/api/rooms/:id` | 방 정보(멤버, 마지막 메시지, 안 읽은 수, 진행 중인 통화) |
| POST | `/api/rooms/:id/invite`, `/leave`, `/read` | 초대 `{userIds}`, 나가기, 읽음 표시 `{messageId}` |
| POST | `/api/rooms/:id/decline-call` | 수신 거절 (알림의 거절 버튼, 서버에 연결되지 않은 상태에서도 동작) |
| POST | `/api/push/register`, `/api/push/unregister` | FCM 기기 토큰 등록/해제 `{token}`. 토큰은 로그인 세션에 묶여 로그아웃하면 함께 지워짐 |
| GET | `/api/rooms/:id/messages?before=&limit=` | 메시지 이전 페이지 조회(최대 100) |
| POST | `/api/meetings` | `{name?}` → `{room}` 회의방 만들기 (초대 링크 코드 포함) |
| GET | `/api/meetings/:code` | (로그인 불필요) 링크를 연 사람에게 보여 줄 방 정보 `{meeting:{code, name, meeting, guestAllowed, memberCount, inCall}}` |
| POST | `/api/guest` | (로그인 불필요) `{name, code}` → `{token, user, room}` 손님으로 회의방 입장. 손님 세션은 24시간 |
| POST | `/api/meetings/:code/join` | → `{room}` 링크로 방 들어가기 (회원은 회의방/단체방, 손님은 회의방만) |
| POST / DELETE | `/api/rooms/:id/link` | 단체방 초대 링크 만들기(이미 있으면 새 코드로 바뀌어 이전 링크는 못 씀) / 링크 끄기 |
| WS | `/ws` | 첫 메시지 `{type:'auth', token}` 이후 실시간 이벤트 |

`/api/signup`, `/api/login`, `/api/guest`, `GET /api/meetings/:code`를 뺀 모든 API는 헤더 `Authorization: Bearer <token>`이 필요합니다.
방 정보(`room`)에는 `meeting`(회의방 여부)과 `inviteCode`(초대 링크 코드, 없으면 null)가 있고, 멤버 중 손님은 `guest: true`입니다.

WebSocket 메시지:

- 클라이언트 → 서버: `auth {token, foreground, platform: android|desktop|web}`, `app-state {foreground}`, `msg {roomId, body, clientId}`, `call-start {roomId, video}`, `call-join`, `call-decline`, `call-leave {roomId}`, `rtc {roomId, to, kind: offer|answer|ice, ...}`
- 서버 → 클라이언트: `registered`, `presence`, `profile {user}`, `message`, `room`, `room-removed`, `call-ring`, `call-joined {participants}`, `call-peer-joined`, `call-peer-left`, `call-ended {reason}`, `call-state`, `rtc`, `error`
- 그룹 통화는 새로 들어온 참가자가 이미 있는 참가자 각각에게 offer를 보냅니다. `rtc`는 같은 통화의 참가자끼리만 전달됩니다.
- 회의방은 통화를 시작해도 벨이 울리지 않고(`call-state`로 "회의 중"만 알림), 참가자가 모두 나갈 때까지 계속됩니다.

- 로그인은 **Begent 계정(SSO)** 으로 합니다(서버에 `SSO_CLIENT_ID` 가 있을 때). 가입, 비밀번호 변경·찾기, 탈퇴는 Begent 계정 화면에서 합니다.
  - 처음 들어온 Begent 계정은 "기존 계정 연결"(예전 영상통화 아이디·비밀번호 1회 확인) 또는 "새로 시작"(아이디는 Begent 아이디, 겹치면 `_2` …)을 고릅니다. 이메일이 같다고 자동으로 연결하지 않습니다.
  - 연결은 `users.sso_sub`(OIDC `sub`)로 합니다. 영상통화 아이디(친구·방이 참조하는 키)는 그대로이고, 앱 안의 표시 이름도 따로 관리합니다.
  - Begent 계정을 탈퇴하면 웹훅으로 그 계정의 모든 로그인이 풀리고 연결이 끊깁니다(대화 기록은 남음).
  - `SSO_CLIENT_ID` 가 없으면 예전처럼 아이디/비밀번호로 가입·로그인합니다(로컬 개발, 테스트).
- 아이디: 영문 소문자, 숫자, `_` 4~20자. 세션 토큰 유효기간은 180일
- 로그인·가입·계정 연결 시도는 IP당 10분에 20회로 제한합니다.
- 같은 계정으로 여러 기기(휴대폰, PC 앱, 브라우저)가 동시에 접속할 수 있습니다.
  - 메시지와 벨은 모든 기기로 갑니다. 한 기기에서 전화를 받거나 거절하면 다른 기기의 벨은 멈춥니다. 통화에는 기기 하나만 참가합니다.
  - 휴대폰 푸시: 메시지는 어느 기기에서도 앱을 보고 있지 않을 때만, 전화는 휴대폰 앱이 화면에 떠 있지 않으면 보냅니다(PC와 휴대폰이 함께 울림).
- 손님(회의 링크로 들어온 사람)은 아이디가 `guest_`로 시작하며 로그인할 수 없습니다. 자기가 들어간 회의방의 채팅과 통화만 쓸 수 있고, 24시간 뒤 세션이 끝나면 방에서 자동으로 빠집니다. 친구로 추가하거나 초대할 수 없습니다.

## 1. 서버 실행 (로컬)

```bash
cd server
npm install
npm start          # ws://<PC IP>:8080
npm test           # 프로토콜 스모크 테스트
```

브라우저에서 `http://localhost:8080`(운영: `https://chat.begentgroup.com`)을 열면 웹 클라이언트를 씁니다. 기능은 PC 앱과 같습니다(트레이, 자동 실행만 없음).
브라우저는 보안 정책 때문에 `localhost` 또는 `https`에서만 카메라와 마이크를 쓸 수 있습니다.

## PC 앱 (Windows)

`desktop/`은 Electron 앱입니다. 창에는 서버의 웹 클라이언트를 띄우므로 서버를 배포하면 PC 앱 화면도 함께 바뀝니다.

```bash
cd desktop
npm install
npm start                    # 운영 서버(https://chat.begentgroup.com)에 접속
npm run start:local          # 로컬 서버(http://localhost:8080)에 접속
npm run dist                 # 설치 파일: dist/VideoCall-Setup-1.0.0.exe
npm run icon                 # 아이콘 다시 만들기 (desktop/build, desktop/assets, server/public 의 icon.png)
```

- **백그라운드 실행**: 창을 닫으면 트레이로 들어가 서버 연결을 유지하고 전화와 메시지를 받습니다. 종료는 트레이 아이콘 오른쪽 클릭 → 종료.
- **Windows 시작 시 자동 실행**(기본 켬, 설치한 앱에서만): 창 없이 트레이로 시작합니다. 설정 화면이나 트레이 메뉴에서 끌 수 있습니다.
- 전화가 오면 창이 맨 앞에 뜨고 벨이 울리며 작업 표시줄이 깜빡입니다. 메시지는 Windows 알림으로 표시되고, 안 읽은 메시지가 있으면 작업 표시줄 아이콘에 빨간 점이 붙습니다.
- 회의 링크: 웹 페이지의 "PC/휴대폰 앱으로 열기"나 `videocall://meet/<코드>` 링크로 앱이 열리고 그 회의에 들어갑니다. 앱 안의 회의 탭 → 🔗 에 링크를 붙여 넣어도 됩니다.
- 화면 공유: 통화 화면의 "화면 공유"로 화면 전체나 창 하나를 골라 공유합니다(영상통화에서만).
- 설치 파일은 코드 서명이 되어 있지 않아 처음 실행할 때 Windows SmartScreen 경고가 나올 수 있습니다("추가 정보" → "실행").
- 서버 페이지만 창에 띄우고, 다른 주소는 기본 브라우저로 엽니다. 카메라/마이크/알림/화면 공유 권한은 서버 페이지에만 줍니다.

## 회의방

- 웹/PC: 회의 탭 → ➕ 새 회의 → 링크 복사. 받은 사람이 링크를 열면 "손님으로 참여"(이름만 입력) 또는 "로그인하고 참여"를 고릅니다.
- 입장할 때 영상/음성/채팅만 중에서 고릅니다. 통화 화면에서 마이크, 카메라, 화면 공유, 채팅 패널, 초대 링크를 씁니다.
- 회원이 링크로 들어오면 그 방이 자기 대화 목록에 남아 나중에도 채팅할 수 있습니다.
- 일반 단체방도 초대 링크(🔗)를 만들 수 있습니다. 단체방 링크는 회원만 들어올 수 있습니다.
- Android: 아래쪽 **회의** 탭에서 "새 회의"로 회의를 만들고(만든 뒤 링크 공유/복사, 바로 시작), "링크로 참여"에 링크나 코드를 붙여 넣어 들어갑니다. 단체방/회의방 메뉴의 "초대 링크 공유"/"초대 링크 복사"로 링크를 보내고, `videocall://meet/<코드>` 링크(웹 페이지의 "앱으로 열기")로도 회의에 들어갑니다. 손님 입장은 웹에서 합니다.

## 2. 앱 빌드 및 설치

Android Studio에서 `android/` 폴더를 열고 실행합니다. 명령줄로 빌드하려면 다음과 같이 합니다.

```bash
cd android
./gradlew assembleDebug      # 결과: app/build/outputs/apk/debug/app-debug.apk
./gradlew assembleDebug -PserverUrl=http://10.0.2.2:8080   # 테스트 서버(에뮬레이터에서 본 PC의 localhost)로 빌드, http 허용
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

앱은 `https://chat.begentgroup.com`(WebSocket은 `wss://chat.begentgroup.com/ws`)에 접속합니다.
다른 서버를 쓰려면 `android/app/build.gradle.kts`의 `SERVER_URL`과 `WS_URL`을 바꾸세요.

**Begent 계정으로 로그인**을 누르면 로그인 화면(Custom Tab)이 열리고, 로그인하면 앱으로 돌아옵니다. 그러면 **친구**, **대화**, **회의** 탭이 나옵니다. 비밀번호 변경과 탈퇴는 내 프로필 → Begent 계정 관리에서 합니다.

- 친구 탭: 아이디로 친구 추가(+ 버튼). 친구를 누르면 1:1 대화방이 열립니다.
  - 친구를 길게 누르면 편집 창: 별명(나에게만 보이는 이름) 변경, 친구 삭제
  - 오른쪽 위 ✎(편집): 여러 친구를 골라 한 번에 삭제, 친구별 별명 변경
  - 오른쪽 위 QR: 내 QR 코드 표시. 상대가 앱에서 이 QR을 스캔하면 상대의 친구 목록에 내가 추가됩니다. 같은 화면과 + 버튼의 "QR 코드 스캔으로 추가"로 다른 사람의 QR을 스캔합니다.
  - QR 내용은 `videocall://add-friend?id=<아이디>` 입니다. 앱의 스캐너 대신 기본 카메라 앱으로 찍어 링크를 열어도 앱이 열리고 추가 여부를 묻습니다.
- 대화 탭: 대화방 목록(마지막 메시지, 안 읽은 수, 통화 중 표시). "단체방 만들기"로 여러 친구를 골라 단체방을 만듭니다.
- 대화방: 메시지 전송, 위로 스크롤하면 이전 메시지 로드. 오른쪽 위 📞/🎥로 방 전체에 음성/영상통화를 겁니다. 메뉴에서 초대, 나가기.
- 통화 중인 방에는 "참여" 배너가 보여 나중에 들어갈 수 있습니다. 통화가 끝나면 방에 "영상통화가 종료되었습니다 (01:23)" 같은 기록이 남습니다.
로그인 정보가 저장되어 앱을 다시 열면 자동으로 로그인되고, 네트워크가 끊기면 자동으로 재연결합니다.

## 3. 푸시 알림 (앱이 꺼져 있을 때 전화/메시지 받기)

Firebase Cloud Messaging(FCM)을 씁니다. 서버는 앱이 꺼져 있거나(연결 없음) 백그라운드에 있는 사용자에게만 푸시를 보냅니다.

| 푸시 | 앱 동작 |
|---|---|
| `message` | 대화방별 메시지 알림 (최근 8개를 이어 붙임). 누르면 그 대화방이 열림 |
| `call` | 전화 알림(CallStyle, 벨소리 반복, 잠금 화면에서는 전체 화면). 받기/거절 버튼 |
| `call-cancel` | 다른 곳에서 받음/거절/통화 종료 시 전화 알림 제거. 놓친 전화면 부재중 알림 |

- 삼성 등 일부 기기는 백그라운드 앱을 10초쯤 뒤에 얼려서 WebSocket 으로는 전화를 받을 수 없습니다. 우선순위가 높은 FCM 메시지는 얼어 있는 앱도 깨웁니다.
- 메시지 내용은 FCM(Google 서버)을 거쳐 전달됩니다. 종단간 암호화는 아닙니다.
- 앱은 전화가 오거나 통화 중일 때만 잠금 화면 위에 표시됩니다.

### Firebase 설정

1. [Firebase 콘솔](https://console.firebase.google.com)에서 프로젝트를 만듭니다 (Google Analytics는 꺼도 됨).
2. 프로젝트에 Android 앱을 추가합니다. 패키지 이름은 `com.example.videocall`(`android/app/build.gradle.kts`의 `applicationId`)입니다.
   받은 `google-services.json`을 `android/app/`에 두고 앱을 다시 빌드합니다. 파일이 없으면 푸시 없이 빌드되고 홈 화면에 안내가 나옵니다.
3. 프로젝트 설정 → 서비스 계정 → "새 비공개 키 생성"으로 서비스 계정 키(JSON)를 받습니다. **이 키는 비밀입니다.** 저장소에 넣지 마세요.
4. 서버의 `.env`에 base64로 넣고 컨테이너를 다시 만듭니다.

```bash
# 키 파일을 서버로 복사(본인만 읽기 가능) -> .env 에 base64 로 저장 -> 임시 파일 삭제 -> 컨테이너 다시 만들기
ssh guest 'umask 077; cat > /tmp/fcm.json' < service-account.json
ssh guest 'sudo sh -c "cd /opt/videocall/deploy && sed -i /^FCM_SERVICE_ACCOUNT_B64=/d .env && echo FCM_SERVICE_ACCOUNT_B64=$(base64 -w0 /tmp/fcm.json) >> .env && docker compose up -d videocall"; rm -f /tmp/fcm.json'
curl -s https://chat.begentgroup.com/health     # "push":true 이면 켜짐
```

## 4. 인터넷 서비스로 배포 (TURN 포함)

서로 다른 네트워크(LTE와 Wi-Fi 등)에 있는 기기를 연결하려면 TURN 서버가 필요합니다.

```bash
cp .env.example .env        # PUBLIC_IP, TURN_SECRET 입력
docker compose up -d
```

- 방화벽에서 TCP 8080, TCP/UDP 3478, UDP 49160-49200 포트를 엽니다.
- 서버가 접속한 사용자마다 시간 제한이 있는 TURN 자격증명을 발급합니다(coturn `use-auth-secret`).
- 실제 서비스에서는 Nginx 등으로 TLS를 붙여 `wss://`를 사용하고, `AndroidManifest.xml`의 `usesCleartextTraffic`을 `false`로 바꾸세요.

## 기능

- Begent 계정(SSO) 로그인, 기존 계정 연결, 자동 로그인
- 친구(주소록): 아이디나 QR 코드로 추가, 별명 지정, 한 명씩 또는 여러 명 삭제, 친구의 접속 상태 표시
- 대화방: 1:1 방과 단체방(최대 50명), 초대, 나가기, 메시지 저장(최대 2000자), 안 읽은 수, 이전 메시지 페이지 조회
- 회의방: 링크로 초대, 손님(계정 없이) 참여, 벨 없는 회의 통화, 통화 중 채팅, 화면 공유(웹/PC)
- PC 앱: 트레이 상주, 자동 실행, 전화/메시지 알림, 회의 링크 열기
- 여러 기기 동시 접속 (휴대폰 + PC + 브라우저)
- 다자간 음성/영상통화: 방 단위로 발신, 수신(벨소리/진동), 거절, 나중에 참여, 나가기. 참가자 수에 맞춰 화면을 나누어 표시
  - 영상통화 최대 6명, 음성통화 최대 8명. 받을 사람이 모두 거절하면 바로 종료, 아무도 받지 않으면 45초 뒤 종료
  - 2명 이상이 통화하다가 1명만 남으면 자동 종료
- 통화 중 마이크 켜기/끄기, 카메라 켜기/끄기, 전면/후면 카메라 전환, 스피커폰, 통화 시간 표시
- 통화 기록(종료, 부재중, 취소, 받지 않음)을 방에 시스템 메시지로 남김

## 한계 및 다음 단계

- 앱이 꺼져 있을 때 전화/메시지를 받으려면 위의 Firebase 설정이 필요합니다. 사용자가 앱을 강제 종료하면 Android 정책상 다시 열 때까지 푸시를 받지 못합니다.
- 공인 IP가 바뀌면 최대 5분 안에 자동으로 반영됩니다. 그동안 TURN을 거치던 통화는 끊길 수 있습니다. 서버 사설 IP(192.168.0.24)가 바뀌는 경우도 coturn에는 자동 반영되지만, **공유기 포트포워딩 대상은 직접 바꿔야 합니다.** 공유기에서 서버 IP를 고정 할당해 두는 것을 권장합니다.
- TURN 중계 포트가 41개(49160-49200)라서 TURN을 거치는 동시 연결(참가자 쌍)은 약 20개까지입니다. 늘리려면 포트 범위를 넓히세요.
- 메시 방식이라 참가자가 N명이면 각 기기가 영상을 N-1번 인코딩해서 올려 보냅니다. 영상은 6명 정도가 한계입니다. 더 큰 통화가 필요하면 SFU(mediasoup, LiveKit 등)로 바꿔야 합니다.
- 회의 통화도 같은 메시 방식이라 영상은 최대 6명, 음성은 8명입니다(회의방 멤버는 50명까지 들어올 수 있지만 통화는 이 인원까지).
- Android 앱에는 화면 공유가 없습니다. 웹/PC에서 공유한 화면은 Android에서도 보입니다.
- PC 앱은 Windows용 설치 파일만 만듭니다. 자동 업데이트는 없지만 화면(웹 클라이언트)은 서버에서 받아 오므로 서버 배포만으로 대부분 바뀝니다.
- TURN을 거치는 그룹 통화는 참가자 쌍마다 중계 포트를 쓰므로 TURN 포트 범위를 더 빨리 소모합니다.
- 사진/파일 전송은 아직 없습니다. 알림에서 바로 답장하는 기능도 없습니다.
- 백그라운드에서도 통화를 유지하려면 포그라운드 서비스(`microphone|camera` 타입)를 추가해야 합니다.
- 모든 ABI의 WebRTC 네이티브 라이브러리가 포함되어 APK가 약 60MB입니다. 배포할 때는 AAB나 `abiFilters`로 크기를 줄이세요.
- 프로젝트 경로에 한글이 있어서 `gradle.properties`에 `android.overridePathCheck=true`를 추가했습니다. 빌드에 문제가 생기면 영문 경로로 옮기세요.
