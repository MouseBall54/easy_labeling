---
name: easylabel-mask-annotate
description: Easy Labeling의 Segmentation 워크플로에서 클래스 마스크를 만들거나(AI Select, 박스에서 변환), 거친 마스크의 경계·잡티·구멍을 정리하거나, 영역을 지우고 클래스를 바꿀 때 사용한다. YOLO 박스 작업에는 쓰지 않는다.
metadata:
  tool-version: 3.17.0
  permission: W1
---

# Segmentation 마스크 만들기·정리

## 목적
현재 이미지의 클래스 마스크(픽셀마다 클래스 id 하나)를 상황에 맞는 방법으로 만들고, 숫자 검사로 정리한 뒤 저장한다.

## 사용 시점
- 이럴 때 쓴다: 빈 마스크를 처음 만들 때, Detection 박스를 마스크로 바꿀 때, 거친 마스크의 경계를 엣지에 맞출 때, 잡티·구멍·붙은 영역을 고칠 때.
- 이럴 때는 쓰지 않는다:
  - 박스 작업: easylabel-box-annotate
  - 정답 마스크와 점수만 비교할 때: easylabel-label-check

## 사전 조건
- `app_state`로 버전을 확인한다. Segmentation 툴은 앱 3.5.0 이상에 있다.
- `set_workflow` "segmentation"으로 전환한다.
- 마스크 class 0은 배경이다. 칠할 때는 class 1 이상을 쓴다. 클래스 의미는 데이터셋마다 다르니 `get_classes`로 확인한다.
- 마스크 영역에는 id가 없다. 영역은 안쪽의 한 점(`seed`)으로 지정하고, 마스크를 편집할 때마다 `get_regions`로 seed를 다시 읽는다.

## 절차
1. 현재 마스크를 숫자로 읽는다 — 호출: `get_regions`, `analyze_masks`
2. 상황에 맞는 방법을 고른다.
   - **영역이 이미 있을 때(거친 마스크)**: `clean_masks`에 `snapPx: 3`을 준다. 경계가 밝기 경계로 옮겨진다. `analyze_masks`가 제안하면 `removeSpecks`와 `fillHoles`도 함께 준다. 몇 초 만에 끝나고, 측정상 가장 정확했다.
   - **박스는 있고 마스크가 비어 있을 때**: `boxes_to_masks`에 `snapPx: 3`을 준다. 박스마다 박스 안으로 제한한 AI 영역을 하나씩 만든다. 이어서 `analyze_masks` → `clean_masks`(`fillHoles`)를 실행한다. class 0 박스에는 `classId`를 지정해야 한다.
   - **둘 다 없을 때**: 대상마다 **박스 프롬프트**로 `segment_ai`를 호출하고 `snapPx: 3`을 준다. 반복 구조가 촘촘한 SEM 이미지에서는 점 프롬프트가 기둥 전체를 잡는 일이 많다. 프롬프트는 한 번의 호출에 몰아서 보낸다.
3. AI 결과를 미리보기 숫자로 판단하고, 고른 결과만 적용한다.
   - 볼 값: `score`, 예상 크기 대비 `pixels`, `edgeFit`(약 1이면 엣지 없음, 2 이상이면 뚜렷한 엣지).
   - 경계가 부드러운 TEM 입자는 `edgeFit`이 1.1~1.3이 나온다. 이때는 `minEdgeFit`을 낮춘다.
4. 개별 영역을 고친다 — 호출: `edit_regions`(seed로 지우거나 클래스 바꾸기, 클래스별 `maxArea` 이하 일괄 삭제), `paint_mask`(rect, circle, polygon, line, `erase`, `backgroundOnly`)
5. 저장한다 — 호출: `list_images {"storage": true, "images": ["<파일명>"]}` → `save`
   - `mask/<이미지>.png`와 `.seg.json`을 그 자리에 덮어쓴다. 이것이 정상 동작이다.
6. 여러 이미지를 처리할 때: 이미지마다 `go_to_image` → 2~5를 반복한다. 마지막에 저장된 마스크 전체를 `analyze_masks` `scope: "folder"`로 검사한다.
   - 폴더 `clean_masks`는 W2다. easylabel-folder-batch의 승인 절차를 따른다.

## 결과 검증
- 성공 기준: `save` 응답에 기록 경로, 클래스별 픽셀 수, 연결 영역 수가 있고, 그 값이 예상 개수와 맞는다.
- 검증 방법:
  - `analyze_masks`의 잡티·구멍·붙은 영역·엣지 이탈 개수가 줄었는지 본다.
  - 정답 마스크가 있으면 `compare_masks`로 IoU와 경계 F1을 비교한다.

## 흔한 실패와 대응
| 증상 | 원인 | 대응 |
| --- | --- | --- |
| 점 하나가 기둥 전체를 잡는다 | 반복 구조라 점 프롬프트가 모호하다 | 대상마다 박스 프롬프트를 쓴다 |
| AI 경계가 미세 구조 바깥으로 약 1.5 px 나간다 | EdgeSAM이 256×256 해상도로 디코딩한다 | `snapPx: 3`을 준다 |
| `boxes_to_masks` 뒤 영역 수가 박스 수보다 적다 | 맞닿은 이웃 영역이 하나로 합쳐졌다(넓게 붙으면 neck 검사도 놓친다) | 합쳐진 영역을 `paint_mask` `erase` 선으로 나눈다 |
| snap 뒤 작은 구멍이 많다 | 질감 있는 대상 안쪽에서 snap이 구멍을 남긴다 | `clean_masks`에 `fillHoles`를 준다 |
| 첫 AI 호출이 약 6초 걸린다 | 이미지당 첫 호출에 인코딩이 들어간다 | 정상이다. 그다음부터는 프롬프트당 약 0.15초다 |
| 이름이 같은 `a.jpg`와 `a.png` | 마스크 파일 하나를 함께 쓴다 | 편집 전에 사람에게 알린다 |

## 금지·승인 필요 작업
- W1: 편집은 호출 하나가 undo 한 단계다. `save` 뒤에는 undo로 파일을 되돌릴 수 없다.
- W2(사람 승인 필수): `clean_masks` `scope: "folder"` 적용. 바뀌는 마스크는 `mask/.easy-labeling/clean-masks-…`에 백업된다.
- 절대 금지: class 0(배경)으로 대상을 칠하지 않는다. MCP 패널의 Stop과 권한 설정을 우회하지 않는다.

## 참고 자료
- references/measurements.md — 방법별 IoU, 경계 F1, 소요 시간. 2단계 선택 기준의 근거.
