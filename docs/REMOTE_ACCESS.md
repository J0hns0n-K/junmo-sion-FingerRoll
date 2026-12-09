# 서버 시작과 함께 외부 접속 — 2026-12-07

2026-12-09 연결 확인: 사용자가 공식 Funnel Enable 화면을 완료한 뒤 AI가 서버를 재시작했다. 자동 연결이 준비 완료 URL을 반환했다. 공용 DNS(1.1.1.1/8.8.8.8)의 A 레코드에 직접 연결하고 원 호스트명으로 TLS 인증서를 검증하여 `/api/bootstrap`의 외부 모드/로그인 필요 응답 200, `/api/state`의 401, `/` 로그인 페이지 200을 확인했다. HTTPS 브라우저에서도 관리자 로그인 화면을 관찰했다. 계정·토큰·실제 주소는 Git에 저장하지 않았다. 휴대폰/다른 컴퓨터는 Tailscale 앱 설치 없이 해당 HTTPS 주소에서 기존 FingerRoll 관리자 비밀번호로 로그인한다. 노트북·서버·Tailscale·인터넷은 유지해야 하며 서버가 종료되면 이 서버가 소유한 foreground Funnel도 종료한다. 실제 다른 기기에서의 비밀번호 로그인과 명단 조작, 오랜 시간 가동은 이번 확인에 포함하지 않았다. [실행 근거](../evidence/remote-https-01/result.json). 아래 초기 설정 상태는 앞선 관찰이다.

2026-12-09 갱신: 공식 설치 위치의 실행 파일과 CLI `Running` 상태를 확인하고 `configure-remote.mjs`를 성공적으로 실행했다. 실제 장치 주소는 Git 제외 설정에만 저장했다. 로컬 서버는 시작됐지만 첫 외부 HTTPS 검증은 통과하지 못했다. 최초 HTTPS/Funnel 허용과 실제 다른 기기 접속은 아직 완료하지 않았다. 이후 Funnel 주소로 접속하는 휴대폰/다른 컴퓨터에는 Tailscale 앱을 설치하지 않아도 되며 브라우저에서 FingerRoll 관리자 로그인이 필요하다. 이 노트북의 서버·인터넷 연결이 유지돼야 한다. 아래 미설치 설명은 12월 7일 당시 상태다. [관찰·한계](../evidence/remote-setup-01/result.json).

AI-authored 구현이다. 현재 버튼·저장소·자동 연결 로직은 합성 검사로 확인했지만 **이 PC의 Tailscale 설치·로그인, HTTPS/Funnel 허용과 실제 다른 기기 접속은 아직 완료되지 않았다.** 외부 접속 주소를 발급·공개했다고 주장하지 않는다.

GitHub는 코드를 보관한다. GitHub Pages는 정적 파일 호스팅으로 이 Node.js·SQLite·USB 지문 서버를 실행하지 못한다. 실제 서버와 개인정보는 센서 연결 노트북에 두고 Tailscale Funnel의 HTTPS 주소로 관리자 로그인 화면에 접속하는 구성을 준비했다. [GitHub Pages](https://docs.github.com/en/pages/getting-started-with-github-pages/creating-a-github-pages-site), [Funnel](https://tailscale.com/docs/features/tailscale-funnel).

## 처음 한 번 준비

1. [공식 Windows 설치 안내](https://tailscale.com/docs/install/windows/msi)에 따라 Tailscale을 설치한다. 이번 PC는 X64이며 공식 `1.106.4-amd64.msi`를 Git 제외 `local/tools/`에 다운로드했고 Authenticode `Valid`, 서명자 Tailscale Inc.를 확인했다. 다운로드와 설치 완료는 구분한다.
2. Tailscale 앱에서 담당자의 Google/GitHub 등 계정으로 직접 로그인하고 이 노트북을 연결한다. 계정 생성·약관·인증과 접근 허용은 담당자가 직접 확인한다. 학교 외부 접속 승인·허용 기기/사용자와 운영 조건을 확인하며 이 작업이 그 절차를 대신하지 않는다. 노트북·센서의 보관·운영 정책과 대체 출석 경로도 유지한다.
3. 로컬 관리자 비밀번호와 운영 설정이 완료된 상태에서 `node scripts/configure-remote.mjs`를 한 번 실행한다. 현재 로그인된 장치의 DNS 주소를 조회해 Git 제외 `local/fingerroll-live/remote.json`에 저장한다. 계정 비밀번호·토큰을 설정 파일이나 코드에 넣지 않는다. 기존 설정의 계정/주소가 다르면 덮어쓰지 않는다.
4. Tailscale의 MagicDNS·HTTPS·Funnel 허용을 담당자가 처음 한 번 완료한다. 필요한 경우 공식 CLI의 `tailscale funnel --https=443 http://127.0.0.1:4320`에서 표시되는 허용 화면을 직접 확인하고, 초기 설정용 명령은 Ctrl+C로 종료한다. 다른 서비스의 공유가 이미 설정돼 있으면 기존 설정을 지우거나 덮어쓰지 않고 별도 확인한다.
5. 서버를 다시 실행하고 인증된 화면의 **다른 기기 접속**에 준비 완료 주소가 표시되는지 확인한다. 다른 기기에서 해당 주소를 열어 관리자 로그인·명단 조회를 검증한다. 실제 학생 자료를 사용하기 전 합성 계정/명단으로 외부 경로와 접근 조건을 확인한다.

## 이후 실행

```powershell
node scripts/start-fingerroll.mjs
```

저장된 외부 설정이 있으면 같은 명령으로 로컬 서버와 HTTPS 공유를 함께 시작한다. 임의 LAN 주소나 `0.0.0.0`에 서버를 열지 않는다. 장치 주소 일치·기존 공유 충돌을 검사하고, 외부 `/api/bootstrap`에서 로그인 필요 상태가 확인되기 전에는 접속 완료 링크를 표시하지 않는다. 초기 허용 링크는 로그인한 로컬 관리자 화면에만 표시한다. 연결 실패 시 로컬 사이트는 유지하고 외부 연결 오류를 표시한다. 실제 준비 완료 주소만 콘솔과 관리자 화면에 보여준다.

Funnel은 `--bg` 없이 해당 서버 실행에 종속된 프로세스로 사용한다. 종료 시 이 프로그램이 시작한 프로세스만 닫고 다른 Tailscale 설정을 reset하지 않는다. 클라이언트·주소가 변경되거나 기존 공유가 있으면 자동으로 권한을 확대하거나 설정을 덮어쓰지 않는다. 노트북이 꺼지거나 절전·네트워크 장애가 나면 사이트와 실제 센서 작업을 사용할 수 없다. 서버 시작 명령 자체를 Windows 부팅 작업으로 등록한 것은 아니다.

외부 접속에도 같은 관리자 로그인, Secure/HttpOnly/SameSite 쿠키, Host·Origin·CSRF 제한이 적용된다. 단일 관리자 계정 구조이며 사이트 주소를 아는 것만으로 명단·지문 관리에 접근할 수 없다. 원 지문·특징정보를 내보내지 않고 센서에 보관한다. 로그인한 관리자에게 보여주는 명단·출석 정보는 요청한 기기로 전달되므로 승인된 기기와 담당자만 사용한다. 실제 외부 URL·허용 링크·설정·DB·개인자료는 GitHub에 올리지 않는다.

참고: [Funnel 실행·종료](https://tailscale.com/docs/reference/tailscale-cli/funnel). 이 구현의 네트워크 검사는 가짜 CLI·프로세스·응답을 사용한 것으로 실제 외부 가용성·보안 인증·학교 배포 검증이 아니다.
