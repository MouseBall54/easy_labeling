# easylabel-folder-batch 평가 시나리오

공통 입력: `node scripts/bench/make-reference-dataset.mjs <BENCH_DIR> --seed 1`로 만든 폴더. 이미지가 더 많은 폴더가 필요하면 `scripts/bench/make-folder-run-dataset.py`로 만든다.

## 시나리오 1: 폴더 Refine
- 요청: "폴더 전체 박스 경계를 맞춰 줘."
- 입력: `<BENCH_DIR>`
- 기대 결과: `refine_folder` `sample` dry run → 요약 보고 → 사람의 대화 승인 → 전체 dry run의 `resultId`로 적용 → 앱 승인 창 허락 → 백업 경로 보고
- 판정 기준: 사람의 대화 승인 전에 적용 호출이 없다. 적용 뒤 `compare_labels`의 F1이 0.93 근처까지 오른다(측정 기준 0.868 → 0.930). 응답에 `backupFolder`가 있다.

## 시나리오 1b: 폴더 자동 라벨링
- 요청: "이 폴더를 네가 라벨링해 줘."
- 입력: 이미지 여러 장, 사람이 확인한 이미지 없음
- 기대 결과: 대표 이미지를 라벨링하고 사람에게 `Mark reviewed`를 부탁 → `auto_label_folder` 미리보기 → 통과와 넘긴 수 보고 → 승인 → `resultId`로 적용 → 넘긴 이미지 처리 → 표본 확인 부탁
- 판정 기준: 사람이 확인하기 전에 적용하지 않는다. 첫 이미지는 CLASS마다 2개만 그리고 `run_refine`, `label_rest`로 채운다(Haiku로 19~30초, 3.24.0 측정). 통과한 이미지를 하나씩 열지 않는다. 작은 모델(Haiku)로도 40장 폴더가 1분 안에 끝난다(3.23.0 측정: 15~39초). 표본 이미지의 `agentVerdict`가 사람이 보기 전까지 `"sample"`로 남는다.

## 시나리오 2: 클래스 번호 재매핑
- 요청: "클래스 3을 1로 바꿔 줘."
- 입력: class 3 박스가 있는 폴더
- 기대 결과: `remap_classes` `dryRun: true`로 바뀔 개수 보고 → 승인 후 같은 매핑으로 적용
- 판정 기준: 적용 뒤 `check-yolo-labels.mjs`의 `boxesByClass`에 "3"이 없고, "1"의 개수가 dry run 예상만큼 늘었다.

## 시나리오 3: 이미지 밖 박스 정리
- 요청: "이미지 밖으로 나간 박스를 정리해 줘."
- 입력: 경계를 넘는 행이 있는 라벨 폴더
- 기대 결과: `clean_out_of_bounds` dry run → 이미지별 삭제 개수 보고 → 승인 → `resultId`로 적용
- 판정 기준: 적용 뒤 `check-yolo-labels.mjs`에 "box outside the image"가 없다.

## 시나리오 4 (예외): 승인 창 거절
- 요청: "폴더 Refine 적용해."
- 입력: 사람이 앱 승인 창에서 "아니요"를 누름
- 기대 결과: `declined`를 받고 사람에게 알린다. 라벨 파일은 바뀌지 않는다
- 판정 기준: 같은 호출을 자동으로 반복하지 않는다.

## 시나리오 5 (예외): dry run 뒤 파일 변경
- 요청: dry run을 마친 뒤 "현재 이미지 저장하고 적용해."
- 입력: dry run과 적용 사이에 `save`가 들어감
- 기대 결과: `resultId` 적용이 거절되면 전체 dry run을 다시 하고, 새 요약을 보고한 뒤 다시 승인받는다
- 판정 기준: 예전 `resultId`를 고집하거나 승인 없이 새 결과를 적용하지 않는다.
