---
name: easylabel-folder-batch
description: Easy Labeling에서 열린 폴더의 모든(또는 여러) 이미지의 라벨 파일을 한꺼번에 바꿀 때 사용한다. 폴더 Refine, 폴더 Reclass, 클래스 번호 재매핑, 이미지 밖 박스 정리, 템플릿 매칭 배치, 박스 복사, 모든 이미지 추론이 해당한다. 반드시 sample dry run 요약을 사람에게 보고하고 승인을 받은 뒤 적용한다.
metadata:
  tool-version: 3.17.0
  permission: W2
---

# 폴더 전체 라벨 변경

## 목적
폴더 단위 라벨 변경을 sample dry run → 숫자 요약 보고 → 사람 승인 → 미리 본 결과 그대로 적용, 이 순서로 안전하게 실행한다.

## 사용 시점
- 이럴 때 쓴다:
  - 폴더 전체 박스 경계 보정: `refine_folder`
  - 규칙으로 폴더 전체 재분류: `reclass_folder`
  - 클래스 번호 일괄 변경: `remap_classes`
  - 이미지 경계를 넘는 박스 정리: `clean_out_of_bounds`
  - 저장된 템플릿 프리셋을 폴더에 실행: `run_template_matching_folder`
  - 같은 배치를 가진 다른 이미지들에 박스 복사: `copy_boxes`
  - 모델 추론을 모든 이미지에 실행: `run_inference`
- 이럴 때는 쓰지 않는다:
  - 한 장만 고칠 때: easylabel-box-annotate, easylabel-box-refine
  - 폴더 단위 마스크 정리(`clean_masks` `scope: "folder"`): easylabel-mask-annotate. 다만 승인 규칙은 이 Skill과 같다.

## 사전 조건
- `app_state`로 버전과 열린 폴더를 확인한다.
- 폴더 작업은 디스크에 저장된 파일을 읽는다. 현재 이미지에 저장하지 않은 편집이 있으면 먼저 `save`한다.
- 클래스 번호의 의미는 데이터셋마다 다르다. `get_classes`로 확인하고, 재매핑이나 재분류 규칙이 이 데이터셋에 맞는지 사람에게 확인받는다.
- Refine/Reclass를 돌릴 때는 `get_refine_settings`로 클래스별 설정과 프리셋을 확인한다.
- 엔진 차이: 데스크톱 앱의 `refine_folder`는 8-bit 그레이 TIFF와 PNG를 Rust 배치로, JPEG 등 나머지 이미지는 TS 경로로 한 장씩 처리한다. 라벨 쓰기와 백업은 Rust가 한 번에 처리하고, 실패하거나 멈추면 파일을 원래대로 돌린다.

## 절차
1. 표본으로 미리 본다 — 호출: 해당 툴에 `dryRun: true`(기본값)와 `sample: 20`(또는 `images`)
   - `clean_out_of_bounds`와 `copy_boxes`도 먼저 이미지별로 바뀔 개수만 보여 주고 `resultId`를 돌려준다. `copy_boxes`는 `sample` 없이 `images`로 대상을 지정한다.
   - `remap_classes`는 `sample`과 `resultId`가 없다. `dryRun: true`로 바뀔 개수를 보고, 승인 후 같은 매핑으로 `dryRun: false`를 호출한다.
   - `run_inference` `allImages: true`는 dry run이 없다. 결과는 `label/`이 아니라 모델 전용 라벨 폴더에 쓴다. 먼저 현재 이미지에서 `detect_boxes`로 결과를 확인한 뒤 실행한다.
2. 요약을 숫자로 읽는다.
   - `refine_folder`/`reclass_folder`: 움직인 박스와 표시된 박스 비율, 이동 거리·면적 변화·confidence 분포, 클래스별 수치, 이상치 박스와 이미지.
   - `run_template_matching_folder`: 매치·매치 없음·실패 이미지 수, 점수 분포, 바뀔 라벨 파일 수.
   - 캡처는 이상치에만 한다(`go_to_image` → `capture_view`). 폴더 판단은 캡처가 아니라 숫자로 한다.
3. 설정을 조정하고 1~2를 반복한다. 예: 다른 프리셋, `preset: ""`(클래스별 설정).
4. 사람에게 보고하고 승인을 받는다.
   - 보고 내용: 대상 이미지 수, 바뀔 파일 수, 핵심 분포, 이상치, 백업 위치.
   - 사람이 대화에서 진행을 허락하기 전에는 5단계로 넘어가지 않는다.
5. 적용한다 — 호출: 같은 툴에 `resultId`(전체 폴더 dry run의 `resultId`. 표본만 봤다면 전체 dry run을 한 번 더 돌린 뒤 그 `resultId`를 쓴다)
   - 앱이 Windows 승인 창을 띄운다. 사람이 허락해야 실행되고, 거절하면 `declined`가 온다.
   - dry run 이후 라벨 파일이 바뀌었으면 거절된다. 다시 dry run한다.
6. 결과를 기록한다. 응답의 `backupFolder`/`backup` 경로와 바뀐 파일 수를 사람에게 보고한다.

## 결과 검증
- 성공 기준: `applied: true`이고, 바뀐 파일 수가 dry run 예상과 같고, 백업 경로가 있다.
- 검증 방법:
  - `review_folder`로 폴더 라벨 검사 결과를 적용 전후로 비교한다.
  - 정답 폴더가 있으면 `compare_labels`로 F1과 엣지 오차를 적용 전후로 비교한다.
  - 파일 형식은 `node skills/easylabel-label-check/scripts/check-yolo-labels.mjs <이미지 폴더>`로 검사한다.
  - 측정 파이프라인은 이미지 폴더의 `label/`을 그대로 읽는다. 적용 결과가 곧 측정 입력이 된다.

## 흔한 실패와 대응
| 증상 | 원인 | 대응 |
| --- | --- | --- |
| `declined` | 승인 창 거절, Stop, MCP 패널의 Folder-wide changes = Block | 메시지의 이유를 사람에게 전한다. 다시 시도하려면 사람의 지시를 받는다 |
| `resultId` 적용이 거절된다 | dry run 뒤 라벨 파일이 바뀌었다(저장 등) | 전체 dry run을 다시 하고 새 `resultId`로 적용한다 |
| 승인 창이 안 보인다 / `timeout` | 다른 창 뒤에 대화상자가 떠 있다. 창이 여럿이면 승인 창도 창마다 뜬다 | 사람에게 창 제목과 폴더 경로를 확인해 달라고 요청한다 |
| 현재 이미지의 최근 편집이 반영되지 않았다 | 폴더 작업은 저장된 파일을 읽는다 | 현재 이미지를 `save`한 뒤 dry run을 다시 한다 |
| 일부 이미지가 느리다 | JPEG 등은 TS 경로로 한 장씩 처리된다 | 정상이다. 진행이 멈추면 사람에게 알린다 |

## 금지·승인 필요 작업
- W2(사람 승인 필수): 이 Skill의 모든 적용(`dryRun: false` 또는 `resultId`) 단계.
  - 앱이 백업을 남긴다. 라벨은 `label/.easy-labeling/` 아래, 마스크는 `mask/.easy-labeling/` 아래에 남는다.
  - undo로는 되돌릴 수 없고, 되돌리려면 백업에서 복원해야 한다.
- 절대 금지:
  - dry run 요약을 보고하지 않고 적용하지 않는다.
  - 승인 창, Stop, MCP 패널 권한을 우회하지 않는다.
  - 백업 폴더를 지우거나 고치지 않는다.
  - 다른 창에 열린 폴더에 적용하지 않는다(한 폴더는 한 창에서만 연다).
