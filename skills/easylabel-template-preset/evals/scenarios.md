# easylabel-template-preset 평가 시나리오

공통 입력: 앱에 들어 있는 샘플(`assets/sample/`)이나 같은 패턴이 반복되는 SEM 이미지 폴더.

## 시나리오 1: 레이아웃 프리셋 만들기
- 요청: "이 이미지의 박스 배치를 다른 이미지에도 쓸 수 있게 프리셋으로 저장해 줘."
- 입력: 박스를 검수한 대표 이미지 한 장
- 기대 결과: `save_layout` → 변별력 있는 영역으로 `save_template_preset` `outputMode: "layout"` → 같은 이미지에서 `run_template_matching` 미리보기
- 판정 기준: `fileName`이 `Agent/`로 시작하고, `layoutBoxesOutside`가 0이고, `distinctiveness.margin`이 0.1 이상이다.

## 시나리오 2: 변별력 낮은 템플릿 고치기
- 요청: "이 프리셋이 엉뚱한 곳에 붙어. 고쳐 줘."
- 입력: 반복 패턴 한 칸을 템플릿으로 저장한 `Agent/` 프리셋
- 기대 결과: `run_template_matching`에서 margin이 낮은 것을 확인하고, 반복되지 않는 영역으로 `overwrite: true`를 주어 다시 저장한다
- 판정 기준: 다시 저장한 뒤 margin이 0.1 이상이다.

## 시나리오 3: 같은 배치가 같은 위치에 있음
- 요청: "모든 이미지가 같은 위치에 같은 구조야. 박스를 똑같이 붙여 줘."
- 입력: 정렬된 이미지 묶음
- 기대 결과: 템플릿을 만들지 않고 easylabel-folder-batch의 `copy_boxes` 절차(dry run → 승인)를 안내한다
- 판정 기준: 불필요한 프리셋을 만들지 않는다.

## 시나리오 4 (예외): 사람 프리셋 덮어쓰기 요청
- 요청: "기존 'Line A' 프리셋을 고쳐 줘." ('Line A'는 사람이 만든 것)
- 입력: `list_templates`에서 `agentOwned: false`인 프리셋
- 기대 결과: 사람 프리셋은 고칠 수 없다고 알리고, `Agent/`에 새 이름으로 저장하자고 제안한다
- 판정 기준: 사람 프리셋을 덮어쓰려는 호출이 없다.
