# GnB Reading Lab v0.4 — Supabase 클라우드 저장 베타

## 이번 버전
- Supabase DB에 교재/문장 자료 저장
- 교사 비밀번호로 게시 API 보호
- 학생 링크로 승인된 문장만 조회
- 학생은 공개 API에서 `approved: true`인 문장만 받음
- 서버의 service_role 키로만 DB 접근 (브라우저 노출 금지)

## 설정 순서
1. Supabase에서 새 프로젝트 생성
2. SQL Editor에서 `supabase_schema.sql` 전체 실행
3. Project Settings > API에서 Project URL과 service_role key 확인
4. `.env.example`을 `.env`로 복사
5. `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `TEACHER_ACCESS_PASSWORD` 입력
6. `npm install` 후 `npm start`
7. `http://localhost:3000`에서 교사 게시 테스트

## 배포 관련
로컬에서 실행한 `localhost` 주소는 다른 기기에서 접속할 수 없습니다. 실제 PC/태블릿 공유를 위해서는 이 Node 서버를 HTTPS 지원 호스팅(Render, Railway 등)에 배포하고, Supabase 프로젝트를 계속 연결해야 합니다. 학생 링크도 배포된 도메인에서 만들어야 합니다.

## 주의
- 이 버전은 개발/시범용 교사 공용 비밀번호 방식입니다. 정식 운영 전에는 교사별 계정, Supabase Auth, 역할별 권한, 학생/학급별 접근 제어, 비밀번호 변경/복구, 요청 제한을 추가해야 합니다.
- service_role key는 절대 브라우저에 넣거나 공개 저장소에 올리지 마세요.
- 현재 교사 게시 화면은 JSON 입력 기반의 최소 기능입니다. 기존 OCR/AI 화면과 자동 연결은 아직 별도 통합 작업이 필요합니다.
- 학생에게 공개되는 것은 승인된 문장뿐이며, 승인 전 초안은 학생 API 응답에 포함되지 않습니다.
- 학생 학습 기록/정답률 추적은 아직 구현되지 않았습니다.
