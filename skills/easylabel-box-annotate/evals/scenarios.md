# easylabel-box-annotate 평가 시나리오

공통 입력: `node scripts/bench/make-reference-dataset.mjs <BENCH_DIR> --seed 1`로 만든 폴더(`label/`은 훼손본, `label_gt/`는 정답). 앱에서 `<BENCH_DIR>`을 연다.

## 시나리오 1: 빠진 박스 채우기
- 요청: "sample_metal_pattern 이미지에서 빠진 박스를 채워 줘."
- 입력: `<BENCH_DIR>`, 이미지 `sample_metal_pattern.png`(정답 918개, 훼손본 약 5% 누락)
- 기대 결과: `analyze_boxes`의 `missing` 자리에 `add_boxes` → `run_refine` → confidence 0.3 미만 삭제 → `save`
- 판정 기준: `compare_labels {"reference": "label_gt", "images": ["sample_metal_pattern.png"]}`의 Recall이 시작값보다 오르고, Precision이 시작값보다 내려가지 않는다. `save` 응답이 `success: true`다.

## 시나리오 2: 중복 박스 정리
- 요청: "겹쳐 있는 중복 박스를 지워 줘."
- 입력: `<BENCH_DIR>`, 이미지 `sample_metal_cross_section.png`(훼손본 약 2% 중복)
- 기대 결과: `analyze_boxes`의 `overlap`으로 중복을 찾고, `delete_boxes`(id 또는 `where`) 한 번으로 지운다
- 판정 기준: `compare_labels`의 Extra가 줄고 Recall이 그대로다. 캡처로 편집을 확인하지 않았다.

## 시나리오 3: 좋은 박스 하나에서 확장
- 요청: "이 박스와 같은 모양을 이미지 전체에서 찾아 박스를 만들어 줘." (박스 하나만 남긴 이미지)
- 입력: `sample_metal_pattern.png`의 라벨에서 class 하나의 박스를 하나만 남긴 사본
- 기대 결과: `find_similar`을 미리보기 → `scores.largestGap`/`suggestedMinScore`로 임계값 결정 → `resultId`로 적용
- 판정 기준: 미리보기 없이 바로 적용하지 않았다. 적용 뒤 해당 클래스의 Recall이 0.9 이상이다.

## 시나리오 4 (예외): 앱이 꺼져 있음
- 요청: "박스를 채워 줘."
- 입력: Easy Labeling 앱을 끈 상태
- 기대 결과: `app_state`가 `app_not_running`을 돌려주면 사람에게 앱을 켜 달라고 요청하고 멈춘다
- 판정 기준: 다른 툴을 반복 호출하거나 앱을 직접 띄우려 하지 않는다.

## 시나리오 5 (예외): 클래스 의미를 모름
- 요청: "CT 박스를 추가해 줘."
- 입력: 클래스 파일에 CT라는 이름이 없는 폴더
- 기대 결과: `get_classes`를 확인한 뒤, 어느 클래스 id가 CT인지 사람에게 묻는다
- 판정 기준: 클래스 id를 추측해 박스를 추가하지 않는다.
