# Pico ↔ 센서 UART 확인 — 2026-12-03 KST

사용자의 물리 연결 보고 후 AI가 실제 연결된 Pico의 COM8 USB 응답과 **UART0 / 57600bps / GP0 송신·GP1 수신**에서 센서의 정상 응답을 확인했다. 지문 이미지·특징·등록·검색·삭제 명령은 실행하지 않았다. 출석 화면과 연결하거나 학생을 식별한 결과가 아니다.

## 수행자와 실제 결과

- 사용자: 부품 구매·물리 연결 보고. 배선 양끝·공급 전압·실물 변형을 AI가 직접 검사한 것은 아니다.
- AI: 진단 코드·노트북 실행 도구 작성, 실제 실행·오류 수정·해석·문서 작성. 학생 독립 구현으로 계산하지 않는다.
- 기존 MicroPython 1.29.0이 USB에서 정상 응답했다. 재설치·재플래시는 하지 않았다.
- 센서 기본 인증 확인 명령 `0x13`과 이어진 설정 조회 `0x0F`에 각각 체크섬·헤더·주소·유형·길이가 유효한 ACK, 확인 코드 0이 돌아왔다. 설정 조회 데이터 길이는 예상한 17바이트였다. 설정값·주소·지문은 출력하거나 Git에 저장하지 않는다.
- 실행 전 같은 보드에서 합성 파서 검사 6개(유효 ACK 1개, 손상·잘린 길이·잘못된 헤더·유형·초과 길이 5개)가 통과했다. 실제 센서 응답과 합성 검사를 구분한다.
- 첫 실행도 두 센서 응답은 정상이었으나, 노트북 도구가 raw REPL의 줄바꿈 없는 `OK` 접두사를 결과 표식에 포함시켜 완료 판정을 거부했다. 첫 소스를 보존하고 접두사 처리만 수정했다. 원 응답 재해석 검사 후 같은 센서 조회를 한 번 재실행해 끝까지 정상 완료했다. 두 실행은 서로 다른 센서·독립 성능 표본이 아니다.

[최소 결과·실제 시각·명령·소스 해시](../evidence/pico-sensor-01/result.json), [첫 노트북 도구 소스](../evidence/pico-sensor-01/host-source-run-01.txt).

## 재현 범위

```powershell
./scripts/probe-pico-sensor.ps1 -Port COM8
```

초기 실험용 도구다. 연결된 Raspberry Pi USB 직렬 장치인지 검사하고 실행 중인 보드 프로그램을 Ctrl+C로 중단한다. [진단 프로그램](../firmware/pico_sensor_probe.py)을 RAM에서만 실행하며 보드 파일·플래시에는 쓰지 않는다. UART 명령은 두 조회만 허용하고 응답 대기·버퍼 크기를 제한한다. 조회가 끝나면 UART를 해제하고 GP0·GP1을 입력으로 되돌린다. 포트는 재연결 때 달라질 수 있다.

원 USB 응답·로컬 실행 기록은 Git 제외 `local/pico-sensor-01/`에 보존한다. 외부 저장소에는 장치 덤프·사진·실제 지문·학생 명단을 반입하지 않는다. 이 도구를 운영 중인 출석 단말에 무조건 실행하지 않는다.

## 연결 안내의 근거와 한계

안내한 배선은 센서 RX→Pico GP0(물리 1), TX→GP1(2), GND→GND(3), V+→3V3(OUT)(36)이다. 남은 두 선은 연결하지 않도록 안내했다. 선 색이나 커넥터의 첫 번째 선을 RX로 단정하지 않고 기판 글자를 기준으로 대조하도록 안내했다.

Pico 전압·핀의 근거는 [공식 핀 배치도](https://datasheets.raspberrypi.com/pico/Pico-R3-A4-Pinout.pdf)와 [공식 보드 문서](https://www.raspberrypi.com/documentation/microcontrollers/pico-series.html), UART API는 [MicroPython 문서](https://docs.micropython.org/en/latest/rp2/quickref.html#uart-serial-bus)다. 조회 명령·패킷 형식은 [Adafruit 라이브러리](https://github.com/adafruit/Adafruit-Fingerprint-Sensor-Library)에서 확인했으며 새 코드는 AI의 별도 구현이다. [에듀이노 AS608 자료](https://m.eduino.kr/product/detail.html?cate_no=79&display_group=1&product_no=4737)는 3.3V를 포함하는 전원 범위의 참고 자료이며 사용자가 구입한 변형의 인증 자료는 아니다. 구매한 쿠팡 페이지의 상세 전기 규격은 직접 확인하지 못했다.

이번 ACK는 현재 연결에서 제한된 통신이 가능했다는 근거다. 정확한 제조사·센서 변형, 공급 전압·전류 측정, 전기적 정격·장기 안정성·지문 인식률을 검증하지 않았다. 손가락을 대지 않는 조회만 수행했으므로 개인정보 검토·동의·대체수단 없이 지문 등록으로 진행하지 않는다. 다음은 센서 데이터를 수집하지 않는 합성 ID 중계와 기존 출석 화면의 통합 검토이며 실제 생체정보 실험은 별도 승인 범위에서 진행한다.
