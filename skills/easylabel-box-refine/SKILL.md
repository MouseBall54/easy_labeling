---
name: easylabel-box-refine
description: Easy Labeling의 현재 이미지에서 박스 경계를 이미지 엣지에 맞추거나(Refine), 규칙으로 클래스를 재분류하거나(Reclass), Refine이 표시한 박스를 검수·승인할 때 사용한다. 여러 이미지를 한꺼번에 Refine/Reclass할 때는 easylabel-folder-batch를 쓴다.
metadata:
  tool-version: 3.23.0
  permission: W1
---

# 현재 이미지 Refine·Reclass·검수

## 목적
현재 이미지 박스의 경계를 SEM/TEM 이미지의 엣지에 맞추고, 확신이 낮은 박스만 골라 검수한 뒤 저장하고 이미지 검수 상태를 기록한다.

## 사용 시점
- 이럴 때 쓴다: 박스 초안을 만든 직후, 경계가 몇 px 어긋난 라벨을 보정할 때, Reclass 규칙으로 클래스를 다시 매길 때, 표시된 박스를 승인하거나 되돌릴 때.
- 이럴 때는 쓰지 않는다:
  - 폴더 전체를 보정할 때: easylabel-folder-batch
  - Refine 파라미터 값(클래스별 설정)을 바꿔야 할 때: MCP로는 바꿀 수 없다. 사람에게 Refine pane이나 Refine Lab에서 바꿔 달라고 요청한다.

## 사전 조건
- `app_state`를 호출해 버전을 확인하고, Detection 워크플로에 박스가 있는 이미지가 열려 있는지 본다. `versionWarning`이 있으면 사람에게 알린다.
- `get_refine_settings`로 현재 설정을 읽는다.
  - Refine 파라미터는 클래스 번호마다 다르다. 설정 파일은 `default` 값 위에 `classes[<classId>]` 값을 덮어쓰는 구조다.
  - 어느 클래스에 어떤 설정이 적용되는지, 사용할 수 있는 프리셋, 활성 프리셋, `reclassRule`을 확인한다.
- 데스크톱 앱에서 Refine 계산은 Rust(`crates/el-core`)로, 웹 버전에서는 TS로 돈다. 두 결과는 같아야 한다. 같은 입력에서 결과가 다르면 고치려 하지 말고 버그로 보고한다.

## 절차
1. 바뀔 결과를 먼저 본다 — 호출: `run_refine`(`dryRun: true`, 필요하면 `annotationIds`나 `classId`로 범위를 줄인다)
   - 응답의 움직인 박스 수, 이동량, 박스와 변별 confidence(0~1, 낮을수록 불확실)를 읽는다.
   - 프리셋을 지정하지 않으면 pane에서 지금 고른 설정으로 돈다. `preset: ""`이면 클래스별 설정(또는 Lab 규칙)으로 돈다.
2. 표시된 박스만 눈으로 본다 — 호출: `capture_view {"refineResultId": "<dry run의 resultId>"}`
   - 움직인 박스와 새 경계(청록 점선)가 한 시트에 나오고, 표시된 박스가 먼저 온다.
   - 박스 외곽선이 엣지를 가리면 `layers: {"boxes": false}`로 다시 캡처한다.
3. 왜 그렇게 움직였는지 확인한다(표시된 박스만) — 호출: `refine_profile`
   - 비슷한 세기의 후보가 둘이면 이웃 엣지가 경쟁 중이다. 박스를 손으로 고치거나 좁힌 뒤 다시 Refine한다.
   - 약한 후보 하나뿐이면 그 변에는 뚜렷한 엣지가 없다.
4. 적용한다 — 호출: `run_refine`(`dryRun` 없이, 1단계에서 받은 `annotationIds`를 범위로 준다)
   - 사람이 손으로 고친 박스를 건너뛸지는 `keepHandEdited`로 정한다.
5. 클래스 재분류가 필요하면 — 호출: `run_reclass`(`dryRun: true`로 미리 본 뒤 적용)
   - 실행 전에 `get_refine_settings`의 `reclassRule`이 이 데이터셋의 클래스 규약과 맞는지 확인한다. 맞지 않으면 실행하지 말고 사람에게 묻는다.
6. 검수한다 — 호출: `review_queue`(`mode: "edge"` 또는 `"reclass"`) → `approve` 또는 `update_boxes`
   - 맞는 박스는 `approve`로 승인하고, 틀린 박스는 `update_boxes`로 고치거나 `undo`로 되돌린다.
7. 저장하고 상태를 기록한다 — 호출: `save` → `set_review_status`(`"reviewed"` 또는 `"needs-review"`). 현재 이미지를 `"reviewed"`로 표시하면 저장하지 않은 박스가 먼저 저장된다.
   - 검수 상태는 `review-state.json`에 에이전트의 판정으로 저장된다. 사람의 검수를 대신하지 않는다. 확신이 없으면 `"needs-review"`에 `note`로 이유를 남긴다.

## 결과 검증
- 성공 기준:
  - `review_queue` 총계가 0이거나, 남은 박스를 사람에게 보고했다.
  - `save`가 `success: true`이고 `writtenPaths`에 해당 라벨 파일이 있다.
- 검증 방법:
  - 정답 라벨 폴더가 있으면 `compare_labels`로 적용 전후 F1과 엣지 오차(`edgeBiasPx`)를 비교해, 오른 쪽만 남긴다. 자세한 방법은 easylabel-label-check에 있다.
  - 편집을 확인하려고 캡처하지 않는다. 툴 응답의 숫자로 확인한다.

## 흔한 실패와 대응
| 증상 | 원인 | 대응 |
| --- | --- | --- |
| 많은 박스가 반대쪽 엣지로 튄다 | 이웃 박스의 엣지가 더 강하다 | `refine_profile`로 후보를 확인하고 박스를 좁히거나 손으로 고친 뒤 그 박스만 다시 실행한다 |
| 특정 클래스만 결과가 나쁘다 | 그 클래스에 맞지 않는 설정이 적용됐다 | `get_refine_settings`에서 그 클래스의 값과 프리셋을 확인하고, 다른 프리셋으로 dry run해 비교한다. 값 수정이 필요하면 사람에게 요청한다 |
| 새로 추가한 박스의 confidence가 0.05 이하다 | 그 자리에 엣지가 없다(잘못 추가한 박스) | `delete_boxes`로 지운다(0.3 미만 기준. 방금 추가한 박스만) |
| `stale_id` | 이미지 이동 뒤 예전 id를 썼다 | id를 다시 읽는다 |
| `declined` | Stop이나 권한 설정 때문이다 | 사람에게 이유를 전한다 |

## 금지·승인 필요 작업
- W1: `run_refine`, `run_reclass`, `approve`, `update_boxes`는 호출 하나가 undo 한 단계다. `save` 뒤에는 undo로 파일을 되돌릴 수 없다.
- 절대 금지:
  - dry run 없이 처음부터 이미지 전체에 적용하지 않는다.
  - 근거 없이 `approve {"all": true}`로 검수 목록 전체를 승인하지 않는다.
  - 사람이 만든 Refine 프리셋을 고치지 않는다(MCP로는 고칠 수도 없다).

## 참고 자료
- ../easylabel-box-annotate/references/measurements.md — Refine이 F1을 얼마나 올리는지, confidence 0.3 기준의 근거.
