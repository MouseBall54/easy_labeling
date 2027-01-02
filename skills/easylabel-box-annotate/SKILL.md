---
name: easylabel-box-annotate
description: Easy Labeling 앱의 현재 이미지에 Detection(YOLO) 박스를 새로 만들거나, 빠진 박스를 채우거나, 중복·잘못된 박스를 고칠 때 사용한다. 한 장 단위 작업이며, 폴더 전체 변경은 easylabel-folder-batch를 쓴다.
metadata:
  tool-version: 3.24.0
  permission: W1
---

# 현재 이미지 박스 라벨링

## 목적
열려 있는 Easy Labeling 창의 현재 이미지에 YOLO 박스를 만들고, 개수·크기·배열이 맞는지 숫자로 확인한 뒤 저장한다.

## 사용 시점
- 이럴 때 쓴다: 빈 이미지에 박스를 처음 만들 때, 빠진 박스를 채울 때, 중복·크기 이상·줄 이탈 박스를 고칠 때.
- 이럴 때는 쓰지 않는다:
  - 박스 경계를 엣지에 맞추거나 클래스를 재분류할 때: easylabel-box-refine
  - 여러 이미지를 한꺼번에 라벨링하거나 바꿀 때: easylabel-folder-batch(`auto_label_folder`)
  - 같은 배치를 다른 이미지에 재사용할 프리셋을 만들 때: easylabel-template-preset
  - 마스크 작업: easylabel-mask-annotate

## 사전 조건
- Easy Labeling 데스크톱 앱이 켜져 있고 MCP 서버(`easy-labeling-mcp.exe`)가 연결돼 있다. 웹 버전에는 MCP가 없다.
- `app_state`를 먼저 호출한다.
  - `versionWarning`이 있으면 앱과 MCP 서버의 릴리스가 다르다는 것을 사람에게 알린다.
  - 이 Skill은 3.24.0 기준이다. 이 Skill에 적힌 툴이 없으면 진행하지 말고 버전 차이를 보고한다.
- 작업할 폴더가 열려 있다. 열려 있지 않으면 `open_folder`를 호출한다(사람이 승인 창에서 허락해야 한다).
- 워크플로가 Detection이 아니면 `set_workflow` "detection"을 호출한다.
- `get_classes`로 클래스 id와 이름을 확인한다. 클래스 번호의 의미는 데이터셋마다 다르다. 어떤 클래스가 무엇인지 모르면 추측하지 말고 사람에게 묻는다.

## 절차
1. 이미지로 이동한다 — 호출: `list_images`(필요하면 `filter: "unlabeled"`), `go_to_image`
   - `annotationId`는 이미지를 불러올 때마다 새로 매겨진다. 이동한 뒤에는 id를 다시 읽는다.
2. 현재 상태를 개수로 파악한다 — 호출: `get_boxes`(`limit: 0`이면 개수만 온다), `analyze_boxes`
   - 이미지 한 장에 박스가 수백~수천 개다. 전체 목록을 읽지 말고 개수, 이상치, 빠진 자리부터 본다.
3. 박스 초안을 만든다. 아래 중 하나를 고른다.
   - 물체가 많을 때(대부분 여기에 해당한다): CLASS마다 또렷하고 잘리지 않은 물체 2개씩만 `add_boxes`로 그린 뒤 `run_refine`을 하고 `label_rest`를 한 번 부른다. 나머지 모든 CLASS를 함께 찾아 넣는다. 한 CLASS 안에 모양이 다른 것(가로형, 세로형)이 있으면 모양마다 2개씩 그린다. 결과의 `next`를 따른다.
     - 물체를 눈으로 전부 그리지 않는다. CLASS마다 `find_similar`를 따로 부르지도 않는다. 닮은 CLASS를 서로 바꿔 넣고, 크기가 다르면 빠뜨린다.
     - `unclear`(CLASS가 애매한 박스)와 `unboxed`(물체일지 모르는 빈 자리)만 그림으로 본다.
   - 한 CLASS나 한 모양만 더 찾을 때: `find_similar`. 미리보기를 보고 `resultId`로 적용한다.
     - 먼저 `minScore: 0.5`로 미리 보고 `scores.largestGap`과 `suggestedMinScore`로 임계값을 정한다.
     - `hitLimit: true`이면 `maxMatches`를 올려 다시 실행한다.
   - 저장된 템플릿이나 레이아웃이 있을 때: `list_templates`를 본 뒤 `run_template_matching`이나 `apply_layout`을 쓴다.
   - YOLO 모델이 있을 때: `load_model` 후 `detect_boxes`로 후보를 보고, `classMap`으로 클래스를 맞춘 뒤 `resultId`/`accept`로 적용한다.
   - 위치를 모르는 새 대상일 때: 박스가 없어도 `capture_view`로 해당 영역을 캡처해 위치를 찾고, PNG 좌표를 이미지 좌표로 변환해 `add_boxes`로 넣는다.
4. 숫자로 점검한다 — 호출: `analyze_boxes`
   - 크기 이상치, 줄·열 이탈, `overlap`(중복 의심), `missing`(빠진 자리)을 본다.
5. 고친다.
   - 빠진 자리: `missing`의 중심과 크기로 `add_boxes`를 호출하고, 새 id에 `run_refine`을 실행한다. Refine 뒤 confidence가 0.3 미만인 박스는 그 자리에 엣지가 없다는 뜻이니 `delete_boxes`로 지운다. 이 기준은 `missing` 자리에 방금 추가한 박스에만 쓴다. 이미 있던 박스는 물체가 흐린 것일 수 있으니 지우지 말고 사람에게 넘긴다(`set_review_status` `"needs-review"`와 `note`).
   - 중복이나 잘못된 박스: `delete_boxes` 또는 `update_boxes`에 `where` 조건(클래스, 크기, 영역)을 준다. id 목록보다 조건을 우선한다.
   - 줄이 어긋난 규칙 배열: 그 클래스에 `arrange_boxes`(`alignRowCenters`, `alignColumnCenters`, 엇갈린 행은 `alignRowSetColumnCenters`)를 실행한 뒤 `analyze_boxes`를 다시 본다.
6. 저장한다 — 호출: `list_images {"storage": true, "images": ["<파일명>"]}` → `save`
   - 저장 전에 출력 경로와 이름 충돌(`a.jpg`와 `a.png`가 라벨 파일 하나를 함께 씀)을 확인한다.
   - `save`는 `label/<이미지>.txt`를 그 자리에 덮어쓴다. 이것이 정상 동작이다.

## 결과 검증
- 성공 기준:
  - `save` 결과가 `success: true`이고 `writtenPaths`에 해당 라벨 파일이 있다.
  - 저장 뒤 `analyze_boxes`에 남은 `missing`과 `overlap`이 사람에게 설명할 수 있는 수준이다.
- 검증 방법:
  - 편집 결과는 툴 응답, `get_boxes`, `analyze_boxes`의 숫자로 확인한다. 편집을 확인하려고 캡처하지 않는다.
  - 저장된 파일은 `read_labels`로 읽거나 `node skills/easylabel-label-check/scripts/check-yolo-labels.mjs <이미지 폴더>`로 검사한다.

## 흔한 실패와 대응
| 증상 | 원인 | 대응 |
| --- | --- | --- |
| `app_not_running` | 앱이 꺼져 있거나 서버의 `--channel`과 창의 채널이 다르다 | 사람에게 앱을 켜고 MCP 패널의 Channel을 확인해 달라고 요청한다 |
| `busy` | 사람이 입력 중이거나 대화상자가 열려 있다 | 잠시 기다린 뒤 다시 호출한다 |
| `timeout` | 앱에 대화상자가 떠 있다 | 사람에게 창을 확인해 달라고 요청한다 |
| `stale_id` | 이미지 이동 뒤 예전 id를 썼다 | `get_boxes`로 id를 다시 읽는다 |
| `declined` | 승인 창 거절, Stop, 또는 MCP 패널 권한(Allow changes 꺼짐) | 메시지에 나온 이유를 사람에게 전한다. 우회하지 않는다 |
| `find_similar` 결과가 실제 개수보다 적다 | 템플릿 크기가 고정이라 크기가 다른 대상을 놓친다 | 크기 그룹마다 좋은 박스를 골라 따로 실행하거나, `analyze_boxes`의 `missing`으로 채운다 |
| 가깝고 작은 대상들이 하나로 합쳐져 잡힌다 | blur가 경계를 지운다 | `blur: 0`이나 더 작은 커널로 다시 실행한다 |

## 금지·승인 필요 작업
- W1: 모든 편집은 호출 하나가 undo 한 단계다(`undo`). `save` 뒤에는 undo로 파일을 되돌릴 수 없으니, 저장 전에 숫자로 확인한다.
- 승인 필요: `open_folder`(앱이 승인 창을 띄운다).
- 절대 금지:
  - 사람이 만든 레이아웃, 프리셋, 클래스 파일을 고치지 않는다. 고칠 수 있는 것은 `agentOwned: true`인 `Agent/` 폴더 파일뿐이다.
  - 한 폴더를 두 창에서 함께 열지 않는다(`open_folder` 결과의 `warning`).
  - MCP 패널의 Stop이나 권한 설정을 우회하지 않는다.

## 참고 자료
- references/measurements.md — 박스 복구 순서의 근거가 된 측정값. 순서를 바꾸고 싶거나 결과가 기대보다 나쁠 때 읽는다.
