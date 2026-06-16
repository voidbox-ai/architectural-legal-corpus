// 이 파일을 복사해서 같은 폴더에 config.local.js 로 저장한 뒤,
// 발급받은 국가법령정보 Open API 사용자 키(OC)를 넣으세요.
//   cp config.example.js config.local.js   (mac/Linux)
//   copy config.example.js config.local.js (Windows)
//
// config.local.js 는 .gitignore 에 등록되어 git에 커밋되지 않습니다.
// 키 발급: https://open.law.go.kr → OPEN API → 신청 (법령 목록·본문 XML 체크)
//
// 환경변수 LAW_OC 를 쓰는 경우 이 파일은 없어도 됩니다.

module.exports = {
  OC: 'YOUR_OC_HERE',
};
