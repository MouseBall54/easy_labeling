# Easy Labeling Skills

다른 에이전트가 Easy Labeling 데스크톱 앱을 MCP(`easy-labeling-mcp.exe`)로 올바르게 쓰게 하는 Skill 모음이다. 이 폴더가 이 툴에 대한 Skill의 유일한 원본이다. 툴의 파라미터와 반환값은 MCP 툴 설명(`crates/el-mcp/src/main.rs`)에만 있고, Skill에는 언제, 어떤 순서로, 무엇을 조심하며 쓰는지만 적는다.

| Skill | 목적 | 대상 툴 버전 | 권한 등급 |
| --- | --- | --- | --- |
| easylabel-box-annotate | 현재 이미지에 YOLO 박스를 만들고 빠진 박스·중복 정리 | v3.17.0 | W1 |
| easylabel-box-refine | 현재 이미지 박스 경계 보정(Refine), 재분류(Reclass), 검수 | v3.17.0 | W1 |
| easylabel-folder-batch | 폴더 전체 라벨 변경(dry run → 보고 → 승인 → 적용) | v3.17.0 | W2 |
| easylabel-template-preset | 박스 배치를 레이아웃·템플릿 프리셋으로 저장하고 검증 | v3.17.0 | W1 |
| easylabel-mask-annotate | Segmentation 마스크 만들기와 정리 | v3.17.0 | W1 (폴더 정리 W2) |
| easylabel-label-check | 측정 전 라벨 품질 점검, 정답 대비 채점 | v3.17.0 | R |

권한 등급:
- R: 읽기만 한다.
- W1: 현재 이미지 편집(호출 하나가 undo 한 단계), 현재 이미지 `save`, `Agent/` 폴더 프리셋 저장.
- W2: 폴더 전체 쓰기. 사람 승인이 필수이고, 백업은 남지만 undo로는 되돌릴 수 없다.

설치 방법(에이전트 앱별)은 `docs/AGENT_MCP_GUIDE_KO.md` 1.1절에 있다.

## 열린 질문
- TODO(질문): Vision Pipeline API의 이미지가 Easy Labeling이 여는 이미지 폴더로 어떻게 들어오는지(복사 위치, 폴더 구조, 네트워크 드라이브 경로 여부). 이 저장소에는 연동 코드가 없다.
  - 앱은 로컬이나 매핑된 경로의 폴더를 `open_folder`(절대 경로, 사람 승인)로 연다.
  - `list_images`에는 폴더를 다시 읽는 옵션이 없다. 폴더를 연 뒤에 들어온 이미지가 보이지 않으면 `open_folder`로 다시 연다.
- TODO(질문): 데이터셋마다 다른 클래스 규약을 에이전트가 어디서 읽어야 하는지. 지금은 클래스 파일(`.yaml`, `id: name`)의 이름과 사람에게 묻는 방법뿐이다. 데이터셋별 규약 파일을 둘지 정해야 한다.

## 툴 갭 (CLI·API·MCP로 할 수 없는 기능)
- Refine 파라미터(`refine-settings.json`의 `default`와 클래스별 값)를 바꾸는 MCP 툴이 없다. 지금은 프리셋 이름만 고를 수 있다(`run_refine`/`refine_folder`의 `preset`).
- 전처리(Processed 뷰) 설정과 전처리 프리셋을 바꾸는 MCP 툴이 없다.
- 결과에 계산 엔진(Rust 네이티브 / TS)이 나오지 않는다. TS와 Rust 결과 차이를 에이전트가 구분할 수 없다.
- 열린 폴더를 다시 읽는(새 이미지 반영) 툴이 없다. `open_folder`로 다시 열어야 한다.
- 라벨 폴더 탭(활성 라벨 폴더)을 바꾸는 툴이 없다(`docs/AGENT_MCP_GUIDE_KO.md` "아직 할 수 없는 일"). 활성 폴더가 아닌 라벨 폴더는 `compare_labels`의 `labels`로 채점 대상으로만 지정할 수 있다.
- 웹 버전(GitHub Pages)에는 MCP가 없다. 데스크톱 앱에서만 쓸 수 있다.
- 앱을 띄우는 툴이 없다. 앱이 꺼져 있으면 사람이 켜야 한다.

## 업무 Skill 후보 (workflows 저장소용)
- Vision Pipeline 이미지 수신 → Easy Labeling 폴더 열기 → 박스 라벨링·Refine·검수 → `label/` 저장 → SEM 측정 파이프라인 실행 요청.
- 측정 결과가 이상한 이미지 → Easy Labeling에서 해당 이미지 `refine_profile`·재보정 → 다시 측정.
- 데이터셋별 클래스 규약 확인 → 측정 파이프라인의 클래스 매핑과 맞추기(`remap_classes` 필요 여부 판단).
