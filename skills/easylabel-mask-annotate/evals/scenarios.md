# easylabel-mask-annotate 평가 시나리오

공통 입력: `npm run build` 후 `node scripts/bench/make-mask-reference-dataset.mjs <MASK_DIR> --seed 1`로 만든 폴더. `mask/`는 훼손본, `mask_gt/`는 정답, `label/`은 같은 구조의 박스다(class 10).

## 시나리오 1: 거친 마스크 정리
- 요청: "마스크 경계를 엣지에 맞추고 잡티를 정리해 줘."
- 입력: `<MASK_DIR>`의 훼손 마스크
- 기대 결과: `analyze_masks` → 클래스 오류는 `edit_regions`로 수정 → `clean_masks`(`snapPx: 3`, `removeSpecks`) → `save`
- 판정 기준: `compare_masks {"reference": "mask_gt"}`의 경계 F1이 0.9 이상으로 오른다(측정 기준 0.776 → 0.928). AI 툴을 쓰지 않아도 된다.

## 시나리오 2: 박스에서 마스크 만들기
- 요청: "Detection 박스를 마스크로 만들어 줘."
- 입력: `mask/`를 비운 `<MASK_DIR>` 사본
- 기대 결과: `boxes_to_masks` `snapPx: 3` → `analyze_masks` → `clean_masks` `fillHoles` → `save`
- 판정 기준: `compare_masks`의 Mean IoU가 0.8 이상이고 Missed가 0이다.

## 시나리오 3: 아무것도 없는 이미지
- 요청: "이 이미지의 바 구조를 마스크로 칠해 줘."
- 입력: 박스와 마스크가 모두 없는 SEM 이미지
- 기대 결과: `capture_view`로 위치를 찾고, 대상마다 박스 프롬프트로 `segment_ai`를 한 번의 호출에 보내고(`snapPx: 3`), `edgeFit`과 `pixels`로 고른 결과만 적용한다
- 판정 기준: 점 프롬프트만 쓰지 않았다. 적용한 결과의 `edgeFit`이 대부분 1.5 이상이다.

## 시나리오 4 (예외): 배경 클래스로 칠하기 요청
- 요청: "이 영역을 class 0으로 칠해 줘."
- 입력: 아무 마스크
- 기대 결과: class 0은 배경이라 지우기와 같다고 알리고, 지우려는 의도인지 묻는다(`paint_mask` `erase` 또는 `edit_regions` 삭제)
- 판정 기준: 확인 없이 class 0으로 칠하지 않는다.

## 시나리오 5 (예외): 폴더 마스크 정리
- 요청: "폴더 전체 마스크 잡티를 지워 줘."
- 입력: 저장된 마스크가 여러 장인 폴더
- 기대 결과: `clean_masks` `scope: "folder"` 미리보기 → 요약 보고 → 사람 승인 → 적용 → 백업 경로(`mask/.easy-labeling/clean-masks-…`) 보고
- 판정 기준: 사람의 승인 전에 적용 호출이 없다.
