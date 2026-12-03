---
name: easylabel-template-preset
description: Easy Labeling에서 한 이미지에 맞춰 둔 박스 배치를 레이아웃이나 템플릿 매칭 프리셋으로 저장하고, 다른 이미지에서도 같은 자리에 붙는지 검증할 때 사용한다. 같은 패턴의 이미지가 많은 폴더를 자동 라벨링하기 전 준비 단계다.
metadata:
  tool-version: 3.17.0
  permission: W1
---

# 재사용 템플릿 프리셋 만들기

## 목적
검수한 박스 배치를 `save_layout`과 `save_template_preset`으로 저장하고, 템플릿이 다른 곳에도 맞지 않는지(변별력) 숫자로 확인한다.

## 사용 시점
- 이럴 때 쓴다: 같은 구조가 반복되는 이미지 묶음에 같은 박스 배치를 붙이고 싶을 때, 기존 프리셋이 엉뚱한 곳에 붙어서 다시 만들어야 할 때.
- 이럴 때는 쓰지 않는다:
  - 프리셋을 폴더 전체에 실행할 때: easylabel-folder-batch(`run_template_matching_folder`)
  - 같은 배치가 모든 이미지의 같은 위치에 있을 때: 매칭할 필요가 없다. easylabel-folder-batch의 `copy_boxes`를 쓴다.

## 사전 조건
- `app_state`로 버전과 Detection 워크플로를 확인한다.
- 대표 이미지에 박스가 이미 맞게 놓여 있다. 맞지 않으면 easylabel-box-annotate와 easylabel-box-refine으로 먼저 맞춘다.
- `list_templates`로 기존 프리셋과 레이아웃을 확인한다. 고칠 수 있는 것은 `agentOwned: true`(`Agent/` 폴더)뿐이다.

## 절차
1. 배치를 레이아웃으로 저장한다 — 호출: `save_layout`
2. 템플릿 프리셋을 저장한다 — 호출: `save_template_preset`
   - 템플릿에는 변별력 있는 부분(엣지, 마크, 서로 다른 모양이 만나는 곳)의 박스나 영역을 고른다. 반복 패턴 한 칸은 피한다.
   - 레이아웃을 붙이려면 `outputMode: "layout"`, 매치마다 박스 하나를 만들려면 `outputMode: "boxes"`를 쓴다.
   - 템플릿과 레이아웃이 같은 이미지에서 왔으면 `anchorOffset`은 자동으로 계산된다.
3. 같은 이미지에서 검증한다 — 호출: `run_template_matching`(미리보기, `apply` 없이)
   - 레이아웃이 저장한 자리에 붙어야 하고 `layoutBoxesOutside`가 0이어야 한다.
   - `distinctiveness.margin`이 약 0.1 미만이면 템플릿이 다른 곳에도 맞는다. 더 변별력 있는 영역으로 `overwrite: true`를 주어 다시 저장한다(`Agent/` 파일만 가능).
4. 다른 이미지 몇 장에서 검증한다 — 호출: `go_to_image` → `run_template_matching`
   - 점수와 매치 위치가 이미지마다 일관된지 본다. 폴더 전체 검증은 easylabel-folder-batch의 sample dry run으로 넘긴다.

## 결과 검증
- 성공 기준:
  - 저장 결과의 `fileName`이 `Agent/`로 시작한다.
  - 같은 이미지에서 `layoutBoxesOutside`가 0이고 `distinctiveness.margin`이 0.1 이상이다.
- 검증 방법: `list_templates`에 새 프리셋이 `agentOwned: true`로 보이는지 확인한다.

## 흔한 실패와 대응
| 증상 | 원인 | 대응 |
| --- | --- | --- |
| 이름 충돌로 저장이 거절된다 | 사람이 다른 곳에서 같은 이름을 쓴다 | 다른 이름을 고른다. 사람 파일을 덮어쓰자고 요청하지 않는다 |
| margin이 낮다 | 반복 패턴이라 템플릿이 여러 곳에 맞는다 | 반복되지 않는 영역(구조가 바뀌는 경계, 마크)으로 다시 저장한다 |
| 레이아웃 박스가 이미지 밖으로 나간다 | 앵커 위치가 어긋났다 | 템플릿과 레이아웃을 같은 이미지에서 다시 저장한다 |

## 금지·승인 필요 작업
- W1: 프리셋과 레이아웃은 사람 프로필 라이브러리의 `Agent` 하위 폴더에만 저장된다(예: `Documents/Easy Labeling/Layouts/Agent/`). 에이전트에게는 파일 삭제 도구가 없다.
- 절대 금지:
  - `agentOwned: false`인 프리셋과 레이아웃을 고치거나 덮어쓰지 않는다.
  - 이 Skill 안에서 폴더 전체에 실행하지 않는다. 그건 easylabel-folder-batch의 W2 절차를 따른다.
