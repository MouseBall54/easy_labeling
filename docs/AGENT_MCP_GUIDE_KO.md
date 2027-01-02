# AI 에이전트 연동 (MCP) 사용 안내

Easy Labeling 데스크톱 앱(Windows 설치형)은 Claude Code, Claude Desktop, Codex, Cursor 같은 AI 에이전트가 **지금 열려 있는 앱 창**을 조종할 수 있게 MCP(Model Context Protocol) 서버를 함께 설치합니다. 에이전트가 한 작업은 화면에 그대로 보이고, 사람이 언제든 되돌리거나 멈출 수 있습니다.

- 로컬 전용입니다. 인터넷, 계정, 마켓플레이스 등록이 필요 없습니다.
- 브라우저 빌드에서는 쓸 수 없습니다.
- 구현 계획과 진행 기록: [AGENT_MCP_PLAN_KO.md](AGENT_MCP_PLAN_KO.md)

## 1. 연결하기

설치 폴더에 `easy-labeling-mcp.exe`가 `Easy Labeling.exe` 옆에 함께 들어 있습니다(기본 위치 `%LOCALAPPDATA%\Easy Labeling\`). 에이전트 앱에 이 파일을 MCP 서버로 한 번 등록합니다. 서버는 어느 클라이언트에서나 같습니다: **stdio(로컬 명령), 인자 없음**(채널 1. 창 여러 개에 에이전트를 따로 붙일 때는 [1.2](#12-창-여러-개에-에이전트-따로-붙이기-채널)의 `--channel`).

**가장 쉬운 방법: 앱의 MCP 패널**

왼쪽 작업 레일 아래쪽의 **MCP** 버튼을 누르면 화면 오른쪽에 MCP 패널이 붙어 열립니다(캔버스가 그만큼 좁아질 뿐 가려지지 않습니다). **Connect**에서 쓰는 에이전트 앱을 고르면, 붙여 넣을 내용이 이 PC의 실제 경로로 채워지고 그 아래에 넣을 위치가 나옵니다. 상자 오른쪽 위 복사 아이콘으로 복사해 붙여 넣으면 됩니다. 위치에 마우스를 올리면 앱별 참고 사항이 보입니다.

| 에이전트 앱 | 넣는 곳 | 형식 |
|---|---|---|
| Claude Code | 터미널에서 `claude mcp add ...` 실행 | 명령 |
| Claude Desktop | `%APPDATA%\Claude\claude_desktop_config.json` (Settings > Developer > Edit Config) | JSON `mcpServers` |
| Cursor | `%USERPROFILE%\.cursor\mcp.json` | JSON `mcpServers` |
| VS Code (GitHub Copilot) | Command Palette > MCP: Open User Configuration (또는 작업 폴더의 `.vscode\mcp.json`) | JSON `servers` (`"type": "stdio"`) |
| Windsurf | `%USERPROFILE%\.codeium\windsurf\mcp_config.json` | JSON `mcpServers` |
| Codex CLI | `%USERPROFILE%\.codex\config.toml` | TOML `[mcp_servers.easy-labeling]`, `tool_timeout_sec = 3600` |
| Gemini CLI | `%USERPROFILE%\.gemini\settings.json` | JSON `mcpServers`, `"timeout": 3600000` |
| OpenCode | `%USERPROFILE%\.config\opencode\opencode.json`(전체) 또는 프로젝트의 `opencode.json` | JSON `mcp` (`"type": "local"`, `"command": [경로]`) |
| LM Studio (로컬 모델) | Program 탭 > Install > Edit mcp.json | JSON `mcpServers` |
| 그 밖의 MCP 클라이언트 | 클라이언트의 MCP 서버 설정 | 이름 `easy-labeling`, stdio, 명령 = 서버 경로 |

- **시간 제한**: 폴더 전체 Refine이나 전체 이미지 추론은 몇 분 걸릴 수 있습니다. Codex(기본 60초)와 Gemini CLI는 설정 예시의 시간 제한 값을 그대로 쓰세요. 서버는 긴 작업 중 15초마다 진행 알림을 보내서, 진행 알림으로 시간 제한을 늘리는 클라이언트에서는 끊기지 않습니다.
- **로컬 모델**: MCP는 클라이언트 기능이라 모델 회사와 상관없이 씁니다. 도구 호출(tool calling)을 지원하는 모델을 MCP를 지원하는 클라이언트(LM Studio 등)에서 고르면 됩니다. 작은 모델은 도구 45개 중 필요한 것을 고르는 데 서툴 수 있으니, 처음에는 "app_state를 불러서 알려줘"처럼 도구 이름을 짚어 시켜 보세요.
- **호환성**: 도구 입력 형식은 Gemini 계열이나 OpenAI 호환 클라이언트도 받아들이는 단순한 JSON Schema로만 내보냅니다. 오래된 MCP 버전(`2024-11-05`)을 쓰는 클라이언트도 연결됩니다.

직접 입력하는 예:

**Claude Code**

```bash
claude mcp add easy-labeling -- "%LOCALAPPDATA%\Easy Labeling\easy-labeling-mcp.exe"
```

(`%LOCALAPPDATA%`가 펼쳐지지 않는 셸에서는 `C:\Users\<사용자>\AppData\Local\Easy Labeling\easy-labeling-mcp.exe`처럼 전체 경로를 씁니다.)

**Claude Desktop, Cursor, Codex 등** — 각 앱의 MCP 설정 파일에 다음처럼 등록합니다(경로의 `\`는 JSON에서 `\\`로 씁니다).

```json
{
  "mcpServers": {
    "easy-labeling": {
      "command": "C:\\Users\\<사용자>\\AppData\\Local\\Easy Labeling\\easy-labeling-mcp.exe"
    }
  }
}
```

사용할 때는 **Easy Labeling 앱을 먼저 실행해 둡니다.** 앱이 꺼져 있으면 모든 도구가 `app_not_running`을 돌려주고, 에이전트가 앱을 대신 띄우지 않습니다(MCP 서버는 앱이 켜질 때까지 기다립니다). 연결된 앱을 닫으면 `easy-labeling-mcp.exe`도 함께 종료됩니다. 앱이 비정상 종료돼도 같습니다. 앱을 다시 켠 뒤에는 에이전트에서 MCP를 다시 연결합니다(Claude Code는 `/mcp`, 다른 앱은 그 앱의 MCP 다시 연결 또는 새 대화). `app_state`는 연결된 창의 채널(`channel`), 앱 버전(`appVersion`)과 MCP 서버 버전(`mcpVersion`)을 함께 돌려주고, 둘이 다르면 `versionWarning`을 붙입니다(오류 메시지에도 같은 안내가 붙습니다). 연결 방식 자체가 다르면 `version_mismatch`가 나옵니다. 둘 다 같은 설치 파일로 설치된 것을 쓰면 사라집니다.

### 1.1 에이전트 스킬 설치 (권장)

MCP 연결만으로도 도구는 쓸 수 있지만, 어떤 순서로 쓰면 정확하고 빠른지(측정으로 확인한 방법)를 에이전트에게 알려 주는 스킬을 함께 두면 결과가 좋아집니다. 스킬은 저장소의 [`skills/`](../skills/) 폴더에 작업별로 하나씩 있습니다(박스 라벨링, Refine·검수, 폴더 전체 변경, 템플릿 프리셋, 마스크, 라벨 점검. 목록은 [`skills/README.md`](../skills/README.md)). 각 폴더의 `SKILL.md`가 스킬 하나입니다. 저장소가 없으면 GitHub의 `MouseBall54/easy_labeling` 저장소에서 `skills/` 폴더를 내려받습니다.

| 에이전트 앱 | 설치 방법 |
|---|---|
| Claude Code | `skills/` 안의 `easylabel-*` 폴더들을 `%USERPROFILE%\.claude\skills\`에 복사합니다(모든 프로젝트에서 사용). 한 프로젝트에서만 쓰려면 그 프로젝트의 `.claude\skills\`에 둡니다. Claude Code를 다시 시작하면 Easy Labeling 작업을 시킬 때 맞는 스킬을 스스로 불러옵니다. |
| Claude Desktop, claude.ai | `easylabel-*` 폴더를 하나씩 zip으로 묶어 Settings > Capabilities의 Skills에서 업로드합니다(스킬 기능이 켜진 계정). |
| Codex CLI | `easylabel-*` 폴더들을 `%USERPROFILE%\.codex\skills\`에 복사합니다(스킬을 지원하는 버전). |
| 그 밖의 클라이언트 | 스킬을 지원하지 않으면 필요한 `SKILL.md`의 본문을 그 앱의 지침 칸(시스템 프롬프트, 규칙 파일, `AGENTS.md` 등)에 붙여 넣습니다. |

PowerShell로 Claude Code에 설치하는 예(저장소를 받아 둔 경우):

```powershell
New-Item -ItemType Directory -Force "$env:USERPROFILE\.claude\skills" | Out-Null
Get-ChildItem "<저장소>\skills" -Directory -Filter "easylabel-*" | Copy-Item -Recurse -Force -Destination "$env:USERPROFILE\.claude\skills\"
```

앱을 업데이트해 도구가 바뀌면 스킬도 같은 버전의 폴더로 다시 복사합니다. 예전 `easy-labeling-mcp` 스킬을 설치해 두었다면 지웁니다.

### 1.2 창 여러 개에 에이전트 따로 붙이기 (채널)

Easy Labeling 창마다 **에이전트 채널**이 하나씩 있습니다. 처음 띄운 창이 채널 1(기본)을, 그다음 창이 비어 있는 다음 번호(2, 3, … 8)를 자동으로 가집니다. 지금 창의 채널은 MCP 패널 **Connect**의 **Channel**에 보입니다. 채널 1이 아닌 창에서 Connect의 붙여 넣을 내용을 복사하면, 그 채널용 서버 항목(이름 `easy-labeling-2`, 인자 `--channel 2`)이 나옵니다. 클라이언트에 채널마다 한 번씩 등록해 두면, 창마다 다른 폴더를 열고 에이전트 여러 개를 동시에 돌릴 수 있습니다.

```bash
claude mcp add easy-labeling-2 -- "%LOCALAPPDATA%\Easy Labeling\easy-labeling-mcp.exe" --channel 2
```

JSON 설정에서는 `"args": ["--channel", "2"]`를 붙입니다. 인자 대신 환경 변수 `EASY_LABELING_AGENT_CHANNEL=2`도 됩니다.

- **현황 보기 (Channels)**: MCP 패널의 **Channels**에 이 PC에서 떠 있는 Easy Labeling 창이 채널 순서대로 한 줄씩 나옵니다(채널 번호, 열린 폴더, 붙어 있는 에이전트 앱). 지금 창은 굵게 `(this window)`로 표시됩니다. 줄에 마우스를 올리면 폴더 전체 경로, 에이전트마다 붙은 시각, 마지막 호출(도구, 에이전트, 시각)이 보입니다. 한 창(채널)에 에이전트가 둘 이상 붙으면 아래에 경고가 뜹니다. 이전 버전 창은 `Another version`으로만 나옵니다. 패널이 열려 있는 동안 2초마다 새로 고칩니다.
- **채널 바꾸기**: Channel에서 다른 번호를 고르면 창이 그 채널로 옮겨 갑니다. 다른 창이 쓰는 번호는 거절되고 그 이유가 아래에 나옵니다. 옮겨 가면 이전 채널의 에이전트는 이 창과 끊기고 `app_not_running`을 받습니다. 그 서버는 꺼지지 않고, 그 채널을 다시 쓰는 창을 기다립니다. 창을 닫았다 다시 띄우면 채널은 다시 자동으로 정해집니다.
- **한 폴더는 한 창에서만**: 두 창이 같은 폴더를 열면 저장할 때 서로의 라벨 파일을 덮어씁니다. 이미 다른 창에 열린 폴더를 열면 앱이 알림을 띄우고, 에이전트의 `open_folder` 결과에는 `warning`이 붙습니다.
- **한 창에 에이전트 둘**: 같은 채널에 서버를 둘 붙여도 연결은 되지만, 호출은 한 번에 하나씩 차례로 실행되고 같은 화면(지금 이미지, Undo 기록)을 함께 씁니다. 동시에 작업시키려면 창을 나눕니다.
- 창마다 OpenCV.js와 AI 모델을 따로 불러오므로, 창 수만큼 메모리를 더 씁니다.

**이렇게 쓰면 좋습니다**

창마다 프로세스가 따로라서 지금 이미지, Undo 기록, 박스 번호(`annotationIds`), 권한, Stop, 승인 창, Activity가 창별로 나뉩니다. 한 에이전트를 멈춰도 다른 창의 작업은 계속됩니다.

1. **폴더 하나에 창 하나, 에이전트 하나.** 큰 데이터셋은 하위 폴더로 나눠 창마다 맡깁니다.
2. **역할을 나눕니다.** 예: 창 1은 Detection 라벨링과 Refine, 창 2는 Segmentation 마스크, 창 3은 다른 데이터셋을 정답과 비교하며 검수.
3. **채널 항목을 미리 등록해 둡니다.** `easy-labeling`, `easy-labeling-2`, `easy-labeling-3`을 등록해 두고 창을 띄우는 순서대로 씁니다. 순서가 어긋나면 패널의 Channel에서 맞춥니다.
4. **에이전트 세션 하나에는 서버 하나만 켭니다.** 한 클라이언트에 채널 서버를 여러 개 켜 두면 에이전트가 같은 도구를 여러 벌 보게 되고, 엉뚱한 창을 조작할 수 있습니다. Claude Code는 터미널마다 채널별 설정 파일 하나만 붙여 실행하면 됩니다(`claude --strict-mcp-config --mcp-config <채널 2용 파일>`).
5. **Channels로 배치를 확인합니다.** 에이전트를 붙인 뒤 Channels에서 창마다 에이전트가 하나씩 붙어 있는지 확인하고, 같은 채널에 둘이 붙어 경고가 뜨면 하나를 다른 채널로 옮깁니다.
6. **첫 호출로 확인시킵니다.** "먼저 `app_state`로 `channel`과 `folder`를 확인해"라고 지시해 두면 다른 창을 조작하는 실수를 막습니다.

**피할 것**

- **프리셋 이름 겹침**: 프로필의 `Agent` 폴더는 모든 창이 함께 씁니다. 두 에이전트가 같은 이름으로 레이아웃이나 프리셋을 저장하면 나중에 저장한 쪽이 남으니, 에이전트마다 이름 앞에 구분자를 붙이게 합니다.
- **승인 창 몰림**: 폴더 전체 작업은 창마다 승인 창을 띄웁니다. 여러 창에서 동시에 뜨면 어느 창의 요청인지(창 제목, 폴더 경로) 확인하고 허락합니다.
- **창을 너무 많이 띄우기**: AI Select나 추론을 많이 쓰는 작업은 PC 메모리를 보며 창 수를 정합니다.

## 2. 에이전트가 할 수 있는 일 (도구 53개)

| 분류 | 도구 | 하는 일 |
|---|---|---|
| 상태·탐색 | `app_state`, `open_folder`, `list_images`, `go_to_image`, `get_classes`, `create_class_file` | 앱 상태 확인, 폴더 열기(**사람 승인**), 이미지 목록과 이동, 클래스 목록, 새 클래스 파일 생성과 선택 |
| 박스 읽기 | `get_boxes`, `read_labels`, `capture_view`, `analyze_boxes`, `compare_labels` | 현재 이미지의 박스(저장 전 편집 포함, 픽셀 좌표, 한 번에 200개씩 나눠 받고 클래스별 개수는 항상 포함), 다른 이미지의 라벨 파일(정규화 좌표), 화면 캡처(PNG) 또는 박스 하나·영역을 확대한 캡처, 박스 여러 개(최대 36개)를 번호 붙은 칸으로 모은 한 장(사람 화면은 그대로. 같은 인자로 다시 캡처했는데 화면이 그대로면 이미지 대신 `unchanged`를 돌려주고, `force`로 다시 받을 수 있음. `layers`로 박스·태그·Refine 표시를 빼고 이미지만 볼 수 있고, `run_refine` dry run의 `resultId`를 `refineResultId`로 주면 바뀔 자리를 하늘색 점선으로 겹친 한 장. 결과의 `viewSource`는 지금 보이는 이미지가 Original인지 Processed인지), 집단 검사(클래스마다 크기가 비슷한 박스끼리 묶어 크기 이상치, 행·열에서 벗어난 박스, 너무 촘촘한 박스, 간격이 건너뛴 빈자리 = 놓친 물체와 그 추정 위치·크기. 클래스와 상관없이 크기가 비슷하면서 겹치는 박스 = 중복 의심. 현재 이미지 또는 `sample`·`images`로 저장된 라벨 파일), 기준 라벨(정답) 비교(이미지 폴더 안의 다른 라벨 폴더와 IoU로 짝지어 정밀도·재현율·F1, 경계 오차 px, 변별 치우침, 클래스 혼동, 놓친·남는 박스. 현재 이미지는 저장 전 편집 포함) |
| 박스 편집 | `add_boxes`, `update_boxes`, `delete_boxes`, `select_boxes`, `arrange_boxes`, `undo`, `redo`, `save` | 추가·이동·크기·클래스 변경·삭제·선택, 되돌리기, 저장(`undo`·`redo`·`save`는 Segmentation에서도 마스크에 동작). id 목록 대신 `where` 조건(클래스, 너비·높이·넓이 범위, 영역 안·밖·겹침)으로 고르기·지우기, `update_boxes`의 `where` + `change`로 맞는 박스를 한꺼번에 이동(`shift`)·크기 변경(`resize`)·클래스 변경(이미지 밖은 잘라 냄). 다른 이미지에서 받은 annotationId를 쓰면 `stale_id`로 알려 줌. `arrange_boxes`는 Arrange 버튼과 같은 정렬(왼쪽·오른쪽·위·아래 맞추기, 열·행 중심 맞추기, 엇갈린 행의 열 중심 맞추기), 같은 간격으로 분배, 같은 크기(중앙값·가장 큰·가장 작은 크기)를 `where`·id·전체·선택 박스에 실행하고 실행 취소 한 단계 |
| 세그멘테이션 | `set_workflow`, `get_regions`, `compare_masks`, `paint_mask`, `edit_regions`, `segment_ai`, `boxes_to_masks`, `analyze_masks`, `clean_masks` | Detection·Segmentation 전환(툴바 탭과 같음), 현재 이미지 마스크를 숫자로 읽기(클래스별 픽셀 수, 연결 영역의 면적·경계 상자·중심·영역 안의 한 점. 저장 전 편집 포함), 정답 마스크와 비교(이미지 폴더 안의 다른 마스크 폴더: 클래스별 IoU·Dice, 경계 F1(허용 2 px), 경계가 평균 몇 px 바깥/안쪽인지, 놓친·남는·클래스 오류 영역), 모양으로 칠하기·지우기(사각형·원·다각형·굵은 선 여러 개를 한 번에, 배경에만 칠하기 선택), 영역 통째로 지우기·클래스 바꾸기(영역 안의 점으로, 또는 클래스와 면적 범위로: 예를 들어 30 px 이하 잡티 한 번에). 편집은 호출마다 실행 취소 한 단계. AI Select(EdgeSAM)를 점·박스 프롬프트 여러 개로 한 번에(박스 안으로 자르기, 가장 큰 조각만, 경계를 이미지 밝기 경계로 몇 px 다듬기 `snapPx`; 결과마다 모델 점수·픽셀 수·경계가 실제 엣지 위에 있는 정도 `edgeFit`. 기본은 미리보기, 고른 결과만 적용), Detection 박스를 마스크로(박스마다 AI Select를 박스 안으로 제한해 실행, 박스 클래스 그대로 또는 지정 클래스, 박스를 얼마나 채웠는지 `fill`, 점수 낮은 박스 목록), 마스크 검사(잡티, 한 영역 안의 구멍, 가는 다리로 붙은 두 영역, 경계가 이미지 엣지에서 벗어난 영역, 영역 경계 상자로 본 크기 이상치·줄 이탈·빠진 자리), 정리(잡티 제거, 구멍 채우기, 가는 다리 끊기, AI 없이 경계를 밝기 경계로 다듬기; 기본은 미리보기). 검사·정리는 `scope: "folder"`·`sample`·`images`로 저장된 마스크 파일에도(정리는 **사람 승인**, 바뀌는 마스크 PNG를 `mask/.easy-labeling/clean-masks-…`에 백업) |
| Refine·검수 | `get_refine_settings`, `run_refine`, `refine_profile`, `run_reclass`, `review_queue`, `approve`, `review_folder`, `set_review_status` | Refine pane과 같은 동작(`dryRun`이면 바뀔 결과만 보고 적용하지 않음), Refine이 각 변을 왜 그렇게 옮기는지(`refine_profile`: Refine Lab의 경계 프로파일을 숫자로. 변마다 고른 경계, 스캔 중 본 강한 경계 후보와 상대 강도, 쓰인 극성과 박스 안·바깥 밝기, 스캔 범위), 검수 대기 목록과 승인, 폴더 전체 라벨 검사, 이미지별 Reviewed / Needs review 표시 |
| 폴더 자동 라벨링 | `auto_label_folder` | 사람이 박스와 CLASS를 확인하고 `Mark reviewed`를 누른 이미지 한두 장을 예시로 삼아 나머지 이미지에 박스를 그리고, 이미지마다 통과인지 사람이 볼 것인지 스스로 나눕니다(3.1b). 기본이 미리보기이고, `resultId`로 적용하면 **사람 승인** 뒤 원본을 백업하고 씁니다 |
| 폴더 전체 변경 | `refine_folder`, `reclass_folder`, `remap_classes`, `clean_out_of_bounds`, `run_template_matching_folder`, `copy_boxes` | 모든 이미지의 라벨 파일 변경(**사람 승인**, 원본 백업). 셋 다 기본이 미리보기(dry run)입니다. `refine_folder`·`reclass_folder`의 dry run은 파일을 쓰지 않고 숫자 요약(움직인·검토 대상 박스 수, 이동 거리·면적 변화·신뢰도 분포, 클래스별, 먼저 볼 이상치 박스와 이미지)과 `resultId`를 돌려주며, `sample`(예: 20장)이나 `images`로 일부만 볼 수 있습니다. `resultId`로 적용하면 미리 본 결과를 그대로 쓰고, 그 사이 바뀐 파일이 있으면 거절합니다. `clean_out_of_bounds`는 Clean outside boxes 버튼과 같은 기준으로 이미지 경계를 넘는 박스를 지우되, 먼저 이미지별로 지울 개수만 보여 주고 `resultId`로 적용합니다(백업 이름 `outside-boxes`). `run_template_matching_folder`는 Run on all images 배치를 dry run으로 돌려 이미지별 매치/매치 없음/실패와 점수, 바뀔 라벨 파일 수를 보여 주고 `resultId`로 씁니다(백업 `template-batch`, 프리셋의 기존 라벨 정책 그대로). `copy_boxes`는 현재 이미지의 박스(전체 또는 `where`)를 다른 이미지들에 복사합니다(이동량 `offset`, 이미지 밖은 잘라 냄, 이미 있는 박스와 IoU 0.5 이상 겹치면 뺌, 백업 `copy-boxes`). 폴더 작업은 저장된 파일을 읽으므로 현재 이미지는 먼저 저장합니다 |
| 현재 이미지 마저 채우기 | `label_rest` | 이미 그린 박스(CLASS마다 2개면 충분)를 예시로 같은 이미지의 나머지 물체를 한 번에 찾아 CLASS와 경계까지 맞춰 넣습니다(undo 한 번). 모든 CLASS를 함께 견주므로 닮은 CLASS가 섞이지 않습니다. 애매한 박스(`unclear`)와 물체일지 모르는 자리(`unboxed`)를 따로 알려 줍니다. 8-bit 그레이 PNG와 TIFF에서 됩니다 |
| 템플릿 매칭·레이아웃 | `find_similar`, `list_templates`, `run_template_matching`, `apply_layout`, `save_layout`, `save_template_preset` | 박스 하나(또는 영역)와 비슷한 것을 현재 이미지에서 찾기(기본은 미리보기, 이미 박스가 있는 곳은 건너뜀. 블러·정확/빠른 모드·검색 영역·NMS·패딩을 바꿀 수 있고, 다른 이미지의 영역을 템플릿으로 쓸 수 있음), 저장된 자동화 프리셋 실행, 레이아웃을 지정한 위치에 적용, 박스를 레이아웃으로 저장, 템플릿 매칭 프리셋 만들기(Template Matching Setup의 Save와 같은 항목, `Agent` 폴더에 저장. 레이아웃 프리셋은 레이아웃과 템플릿이 같은 이미지에서 왔으면 Anchor offset을 앱처럼 자동 계산). 결과에는 판단용 숫자가 붙음: 후보 점수 분포와 진짜 매치와 배경 사이의 가장 큰 점수 간격(`largestGap`, 제안 최소 점수), 예상 개수를 주면 커버리지, 레이아웃 프리셋은 최고 점수와 그와 겹치지 않는 둘째 자리 점수의 차이(`distinctiveness.margin`: 작으면 템플릿이 다른 곳에도 맞음)와 이미지 밖으로 나갈 레이아웃 박스 수. `list_templates`에 `preset`·`layout`을 주면 전체 설정과 레이아웃 박스 |
| 추론 | `inference_status`, `load_model`, `run_inference`, `detect_boxes` | ONNX 모델 로드와 YOLO 추론(모든 이미지는 **사람 승인**). `run_inference`는 모델 전용 라벨 폴더에 쓰고, `detect_boxes`는 현재 이미지의 검출을 파일에 쓰지 않고 후보로 보여 준 뒤(신뢰도, 모델 클래스와 `classMap`으로 바꾼 클래스, 클래스별 개수, 신뢰도 분포) 고른 것만 현재 라벨에 추가합니다(실행 취소 한 단계, 이미 있는 박스와 겹치는 검출은 기본으로 뺌) |

**아직 할 수 없는 일**: Refine Lab·Preprocess 설정 편집, 라벨 폴더 탭 전환, 파일 삭제. 이런 일은 앱에서 직접 합니다.

## 3. 작업별 명령 예시

에이전트에게는 평소 말로 시키면 됩니다. 도구 이름을 몰라도 되고, 클래스는 번호나 이름으로 말하면 됩니다.

### 3.1 시작: 상황 파악

> Easy Labeling 상태 알려줘. 그리고 `D:\data\wafer_A` 폴더 열어줘.

> 라벨 없는 이미지가 몇 장인지, 앞에서 10개만 이름 알려줘.

> 지금 이미지에 클래스별로 박스가 몇 개인지만 알려줘. 목록은 필요 없어.

#### 새 클래스 파일 만들기

`get_classes`에서 확인한 클래스가 작업에 맞지 않으면 이름과 클래스 정의를 주어 `create_class_file`을 호출합니다.

```json
{"name":"specimen","classes":[{"id":"0","name":"Cell"},{"id":"1","name":"Boundary"}]}
```

#### 에이전트가 저장한 프리셋은 `Agent` 폴더에

에이전트가 저장한 레이아웃(`save_layout`), 템플릿 매칭 프리셋, 클래스 파일(`create_class_file`, 프로필 `Class Info` 폴더에 만들 때)은 프로필 폴더의 각 종류 아래 `Agent` 하위 폴더에 저장됩니다(예: `Documents/Easy Labeling/Layouts/Agent/`). 사람이 고른 `Save new presets in` 폴더와는 상관없습니다. 프리셋 선택 목록과 `Preset Library` 창에서 `Agent` 폴더로 보입니다.

- 에이전트는 모든 프리셋을 읽고 실행하지만, 고치거나 덮어쓰는 것은 `Agent` 폴더 안의 파일뿐입니다. `list_templates`의 `agentOwned`가 그 구분입니다.
- 사람 폴더에 같은 이름의 프리셋이 있으면 에이전트의 저장은 거절됩니다.
- 에이전트가 만든 프리셋을 내 것으로 쓰려면 `Preset Library`에서 다른 폴더로 옮깁니다. 그 뒤로 에이전트는 그 파일을 바꾸지 않습니다. 필요 없는 것은 파일이나 `Agent` 폴더째 지우면 됩니다(휴지통으로 가며, 에이전트에게는 파일 삭제 도구가 없습니다).

앱에서 지정한 클래스 저장 폴더에 새 YAML 파일을 만들고 선택합니다. `.yaml` 또는 `.yml`을 생략하면 `.yaml`이 붙습니다. 같은 이름이 있으면 대소문자에 관계없이 `invalid_args`가 반환되며 기존 파일은 보존됩니다. 성공 응답의 `path`는 저장 위치이고 `classFile`과 `classes`는 `get_classes`로 재확인할 수 있습니다. Detection은 클래스 ID 0부터 쓸 수 있고 Segmentation의 전경 마스크에는 양수 ID를 사용합니다.

#### 이미지별 저장 경로와 디스크 상태

`list_images {"storage":true,"offset":0,"limit":20}`은 반환 페이지의 이미지마다 Detection, Segmentation 순으로 `storage` 항목 두 개를 제공합니다. 항목에는 확장자를 포함한 `image`, `workflow`, 활성 저장 폴더 `labelFolder`, 실제 출력 `paths`, 충돌하는 이미지 전체 `conflictingImages`가 있습니다. 충돌 목록에는 다른 페이지나 필터 밖의 이미지도 포함됩니다. Detection 폴더가 연결되지 않았으면 `labelFolder`는 `null`이고 `paths`와 `files`는 비어 있습니다. Segmentation 경로에는 편집용 PNG와 선택한 추가 내보내기 파일이 포함됩니다.

`list_images {"storage":true,"images":["chip_12.tif"]}`처럼 정확한 파일명을 배열로 주면 해당 이미지의 결과를 조회합니다. 이때 Detection의 `boxCount`와 Segmentation PNG의 `pixelsByClass`, `regionsByClass`도 읽습니다. `files[].status`로 파일별 디스크 상태를 확인합니다.

- `missing`은 파일이 없습니다.
- `empty`는 읽을 수 있는 빈 라벨, 전부 배경인 마스크, 또는 주석 없는 내보내기 파일입니다.
- `present`는 내용이 있는 파일입니다.
- `read_error`는 읽거나 해석할 수 없는 파일입니다. `error`에 원인이 표시됩니다.

`canvas`, `unsavedChanges`, `documentPhase`는 캔버스 쪽 상태입니다. `scope.total`은 파일명으로 제한한 범위, `total`은 기존 `filter`까지 적용한 전체 건수, `returned`는 해당 페이지의 반환 건수, `imageCount`는 열린 폴더 전체 건수입니다. 기존 `labeled`·`unlabeled`·`issues` 필터는 이미지 목록의 Detection 상태를 기준으로 합니다. 저장 상태만 확인하려면 `filter`를 생략하고 페이지의 `files[].status`를 확인하세요. 검수 상태는 별도로 조회·설정합니다.

#### 저장 응답 확인

`save {}`의 성공 응답은 디스크 쓰기를 마친 뒤 반환됩니다. 기존 `saved` 필드에 이미지 이름이 담기며, `image`, `workflow`, `success`, `paths`, `writtenPaths`, `action`도 확인할 수 있습니다. 아래는 Detection 예시입니다.

```json
{
  "saved": "chip_12.tif",
  "image": "chip_12.tif",
  "workflow": "detection",
  "labelFolder": "D:/data/label",
  "paths": ["D:/data/label/chip_12.txt"],
  "conflictingImages": [],
  "writtenPaths": ["D:/data/label/chip_12.txt"],
  "success": true,
  "action": "written",
  "boxCount": 3,
  "unsavedChanges": false
}
```

Segmentation은 `boxCount` 대신 편집용 PNG의 `pixelsByClass`와 4방향 연결 기준 `regionsByClass`를 제공합니다. 빈 라벨과 전체 배경 마스크는 파일로 기록되며 `action`은 `written_empty`입니다. 같은 이미지로 `list_images`를 다시 호출해 경로와 수치를 대조할 수 있습니다.

예를 들어 `chip_12.jpg`와 `chip_12.tif`가 같은 파일을 쓰는 경우 `save`는 MCP 오류를 반환합니다. 오류 텍스트에서 경로와 이미지 목록을 볼 수 있고, JSON `structuredContent`에도 상세 정보가 담깁니다.

```json
{
  "saved": null,
  "image": "chip_12.tif",
  "workflow": "detection",
  "labelFolder": "D:/data/label",
  "success": false,
  "action": "not_written",
  "paths": ["D:/data/label/chip_12.txt"],
  "writtenPaths": [],
  "conflictingImages": ["chip_12.jpg", "chip_12.tif"],
  "error": "chip_12.tif (detection, chip_12.txt): Output collision at chip_12.txt: chip_12.jpg, chip_12.tif share this file."
}
```

Segmentation의 여러 출력 중 일부를 완료한 뒤 후속 쓰기에 실패하면 `action`은 `partially_written`이고 `writtenPaths`는 완료된 경로를 나타냅니다. 실패 응답 뒤에는 `list_images`로 디스크 상태를 다시 확인할 수 있습니다. `refine_folder`·`reclass_folder`·`remap_classes`·`clean_masks`·`run_inference`는 공유 출력이 있는 이미지를 `skipped`로 보고합니다. 정상적으로 완료한 쓰기는 `saves`에 이미지, 경로, 결과 수치를 담습니다. `run_inference`의 경로는 결과를 쓰는 모델별 폴더를 가리킵니다. `clean_masks`의 `saves`는 같은 응답의 `images` 페이지 범위를 따릅니다. 폴더 쓰기에 앞서 현재 열린 이미지의 편집을 저장해야 하는 경우에도 충돌 검사가 적용됩니다.

### 3.1b 폴더를 스스로 라벨링하게 하기

1. 대표 이미지 한두 장에 박스를 그리고 CLASS를 정합니다. 에이전트에게 먼저 그리게 해도 됩니다. 에이전트는 CLASS마다 2개씩만 그려 `run_refine`으로 경계를 맞추고(눈으로 그린 박스는 몇 px 어긋나고, 그 어긋남은 나머지로 번집니다) `label_rest`로 나머지를 채웁니다. 맞는지 사람이 보고 Review의 `Mark reviewed`를 누릅니다. Review를 열면 문제가 있는 이미지만 보이므로, 필터를 `Review: All`로 바꿔 그 이미지를 고릅니다.
2. 에이전트에게 시킵니다.

> 내가 확인한 이미지를 예시로 폴더 전체를 자동 라벨링해줘. 먼저 미리보기로 몇 장이 통과하고 몇 장이 나한테 오는지, 이유와 함께 알려줘.

> 좋아, 그 결과로 적용해줘.

3. 적용이 끝나면 Review를 엽니다. `Review: AI agent asks you`에 사람이 볼 이미지만 모입니다. 에이전트가 자신 없어 넘긴 이미지(`Asks you`, 이유가 오른쪽 패널에 보임)와 통과한 이미지에서 무작위로 뽑은 표본(`Sample`)입니다. 맞으면 `Mark reviewed`, 틀리면 고친 뒤 `Mark reviewed`를 누릅니다.

에이전트가 지키는 것:

- 사람이 `Mark reviewed`를 누른 이미지는 바꾸지 않습니다. 누가 그렸는지 모르는 박스가 있는 이미지도 `replaceLabels`를 주지 않으면 그대로 둡니다.
- 이미지 끝에 잘린 물체를 라벨에 넣는지는 예시에서 배웁니다. 예시에 없던 경우면 사람에게 넘깁니다.
- 두 CLASS에 모두 맞는 물체, 물체 같은데 박스가 없는 자리, 예시에 없던 이미지 끝의 물체, 줄에서 빠진 자리(예시가 줄지어 있을 때만), 겹친 박스가 있으면 통과시키지 않습니다. 예시에 있던 CLASS가 하나도 안 보이거나 물체 수가 예시의 40%에 못 미쳐도 넘깁니다. 다른 종류의 이미지가 섞였을 때 이렇게 걸립니다. 의심스러운 박스도 지우지 않고 남겨 둡니다.
- 넘긴 이미지에는 어디가 의심스러운지가 좌표로 붙습니다(`unclear`: CLASS가 헷갈리는 박스, `unboxed`: 물체일 수 있는 자리). 에이전트는 그 자리만 보고 고치거나 사람에게 남깁니다.
- 미리보기의 `onExamples`는 예시 박스를 스스로 다시 그려 본 결과입니다. `found`나 `edgesWithin2px`가 `boxes`보다 많이 적으면 적용하지 말고 더 뚜렷한 예시를 고릅니다.

- 답의 `next`에 다음에 할 일이 적혀 있습니다. 작은 모델(Haiku 등)도 이것만 따라가면 끝까지 갑니다.

속도와 정확도(자체 생성한 SEM 합성 이미지 1280x960, 6코어 PC): 데스크톱 앱은 8-bit 그레이 TIFF와 PNG를 Rust에서 여러 장씩 처리해 이미지당 0.1~0.3초가 걸립니다. 한 장에 물체 50개, CLASS 5종이 무작위로 섞인 이미지 200장을 예시 1장씩으로 라벨링했을 때 물체 11,696개 중 오류는 23개(0.2%)였고, 통과시킨 169장 중 틀린 것은 2장이었습니다. 기울어짐, 촘촘한 배치, 흐림과 잡음, 비슷한 CLASS, 고르지 않은 크기를 섞은 결과입니다. 실제 이미지의 성능은 표본으로 확인합니다. JPEG와 16-bit 이미지, `preset`을 준 실행은 예전의 느린 방법으로 처리합니다.

알아 둘 점: 비슷하게 생긴 물체를 찾는 방법이라 예시에 없는 모양은 놓칠 수 있습니다. 모양이 여러 가지면 모두 나오도록 예시를 고르고, 표본은 꼭 사람이 확인합니다.

### 3.2 박스 하나로 새 이미지 라벨링

> 클래스 2 박스 하나를 템플릿으로 비슷한 걸 찾아서 먼저 미리 보여줘. 몇 개 찾았는지랑 점수 범위만.

> 점수 0.85 이상으로 다시 찾아서 이번엔 박스로 추가해줘.

> 추가된 것 중 아무거나 3개 확대 캡처해서 제대로 잡혔는지 보여줘.

### 3.3 Refine으로 경계 맞추기 (보고 나서 적용)

> 방금 추가한 박스들 Refine 하면 어떻게 바뀌는지 dryRun으로 보여줘. 검토 대상이 몇 개인지도.

> 괜찮으면 적용해줘. 그 다음 검토 대상 박스들을 하나씩 확대 캡처해서 보여줘.

> 괜찮은 건 승인하고, 이상한 건 원래 위치로 되돌려줘.

### 3.4 Reclass로 클래스 바꾸기

> Reclass 규칙이 지금 뭔지 먼저 알려줘.

> 클래스 1 박스에 Reclass 적용하면 몇 개가 어떤 클래스로 바뀌는지 dryRun으로 보여줘.

### 3.5 레이아웃 재사용

> 지금 선택한 박스들을 "한 줄 셀" 레이아웃으로 저장해줘.

> 그 레이아웃을 지금 위치에서 아래로 96px 옮긴 자리에 하나 더 놓아줘.

> 저장된 템플릿 프리셋 목록 보여주고, "Sample Pink Anchor + Layout" 프리셋(샘플 데이터셋) 결과를 미리보기로만 확인해줘.

### 3.6 폴더 전체 품질 점검과 수정

> 폴더 전체 Review 돌려서 문제 있는 이미지와 문제 종류를 정리해줘.

> 중복 박스 문제가 있는 이미지로 가서, 겹치는 박스 확대 캡처해서 보여주고 중복이면 하나 지워줘.

> 끝난 이미지는 저장하고 Reviewed로 표시해줘.

### 3.7 여러 이미지 반복 처리

> 다음 이미지로 넘어가면서 10장 동안 이렇게 해줘: 클래스 0 박스 하나로 비슷한 것 찾기(0.85 이상) → 추가 → Refine → 검토 대상 수 기록 → 저장. 끝나면 이미지별 결과를 표로 정리해줘.

### 3.8 폴더 전체 변경 (승인 창이 뜸)

> 클래스 3을 1로 바꾸면 폴더 전체에서 몇 개가 바뀌는지 먼저 알려줘.

> 좋아, 적용해줘.

승인 창에서 허락하면 실행되고, 원본 TXT는 백업됩니다.

폴더 전체 Refine·Reclass는 먼저 dry run(파일을 쓰지 않는 미리보기)으로 숫자 요약을 받고, 괜찮으면 그 결과를 그대로 적용합니다.

> 20장만 골라서 "Tight" 프리셋으로 Refine dry run 해줘. 검토 대상 비율, 이동 거리 분포, 이상치 박스 상위 5개만 알려줘.

> 이상치 박스 3개만 확대 캡처해서 보여줘.

> 괜찮네. 이번엔 폴더 전체로 dry run 해 보고, 요약이 비슷하면 그 결과로 적용해줘.

적용은 dry run이 돌려준 `resultId`로 하므로 미리 본 결과가 그대로 쓰입니다. 그 사이 라벨 파일이 바뀌었으면 거절되니 dry run을 다시 하면 됩니다.

> 지금 이미지의 클래스 0 박스 중에 크기가 튀거나 줄에서 벗어난 것, 빠진 자리가 있는지 숫자로 알려줘.

> 빠진 자리에 박스를 추가하고 그 박스들만 Refine한 뒤, 겹치는 중복은 확대 캡처로 확인하고 지워줘.

> Segmentation에서 영역마다 경계 상자를 조금 넓혀 AI Select로 다시 그려줘. snapPx 3으로 경계를 다듬고, edgeFit 1.5 이상인 것만 원래 영역과 바꿔. 전후로 `mask_gt` 점수 비교해줘.

> 이 이미지의 박스 라벨을 마스크로 바꿔줘. snapPx 3으로 하고, 점수 낮은 박스 5개는 확대 캡처로 보여줘.

> 마스크 검사해서 붙어 버린 영역은 끊고, 잡티는 지우고, 구멍은 채워줘. 바꾸기 전에 몇 개가 바뀌는지 먼저 알려줘.

세그멘테이션을 시킬 때 알아 두면 좋은 점(측정 결과):

- 이미 영역이 있으면 AI로 다시 그리기보다 `clean_masks`의 `snapPx`(밝기 경계로 다듬기)가 더 정확하고 훨씬 빠릅니다. AI는 새 영역을 만들 때(박스 → 마스크, 놓친 자리) 씁니다.
- 막대·패드처럼 같은 모양이 빽빽이 반복되면 점 하나로는 무엇을 원하는지 모호합니다(점을 찍은 막대 대신 막대 열 전체를 잡은 일이 있었습니다). 물체 하나를 감싸는 박스로 시키고, 결과 픽셀 수가 예상 크기와 맞는지 확인하게 하세요. `edgeFit`은 너무 크게 잡은 영역을 걸러내지 못합니다.
- 경계가 부드러운 TEM 입자는 `edgeFit`이 낮게 나옵니다(1.1~1.3). 이런 이미지에서는 `minEdgeFit`을 낮추거나 쓰지 않습니다.
- 이름은 같고 확장자만 다른 이미지(예: `a.jpg`와 `a.png`)는 라벨 파일과 마스크 파일을 함께 씁니다. 한 폴더에 두지 마세요. avif·webp 이미지는 앱이 열지 않습니다.

AI Select는 프롬프트 하나에 약 0.15초가 걸립니다(이 PC, WebGPU). 영역이 수백 개인 이미지는 1~2분 걸리니 한 번 호출에 프롬프트를 모아 보내게 하세요(이미지 인코딩은 한 번만 합니다).

박스 id(`annotationId`)는 이미지를 열 때마다 새로 매겨집니다. 에이전트는 이미지를 옮긴 뒤 `get_boxes`로 다시 읽습니다.

### 3.8b 정답 마스크와 비교하기

검수를 끝낸 마스크를 이미지 폴더 안의 다른 폴더(예: `mask_gt`, 파일 이름은 `<이미지 이름>.png`)에 두면 에이전트가 그 폴더를 정답으로 점수를 매깁니다.

> Segmentation으로 바꾸고 `mask_gt`를 정답으로 지금 마스크 점수 매겨줘. IoU, 경계 F1, 경계가 바깥으로 퍼졌는지, 놓친 영역 큰 것 5개 알려줘.

`outwardPx`가 +1이면 마스크가 정답보다 평균 1 px 바깥까지 칠해졌다는 뜻이고, -이면 안쪽으로 모자랍니다. 연습용 데이터: `npm run build` 뒤 `node scripts/bench/make-mask-reference-dataset.mjs <폴더>`는 샘플 SEM 이미지 두 장(영역 1205개)에 정답 `mask_gt`와 일부러 망가뜨린 `mask`(영역마다 ±3 px 팽창·침식, 5% 삭제, 3% 클래스 오류, 잡티)를 만듭니다.

### 3.8a 정답 라벨과 비교해 설정 맞추기

검수를 끝낸 라벨을 이미지 폴더 안의 다른 폴더(예: `label_gt`)에 두면, 에이전트가 그 폴더를 정답으로 점수를 매깁니다. 설정을 바꿀 때마다 점수가 올랐는지 숫자로 확인할 수 있습니다.

> `label_gt`를 정답으로 지금 라벨 점수 매겨줘. F1, 경계 오차, 어느 변이 치우쳤는지, 놓친 박스 상위 5개 알려줘.

> 20장 표본으로 Refine dry run 결과를 적용한 것과 안 한 것 중 어느 쪽이 `label_gt`에 더 가까운지 비교해줘.

변별 치우침(`edgeBiasPx`)이 +2이면 라벨이 정답보다 그 변에서 2 px 바깥에 있다는 뜻입니다. 현재 이미지는 저장하지 않은 편집까지 점수에 들어가고, 다른 이미지는 저장된 파일로 계산합니다.

연습용 데이터: `node scripts/bench/make-reference-dataset.mjs <폴더>`는 샘플의 SEM 이미지 두 장(박스 1203개)에 정답 `label_gt`와, 같은 라벨을 일부러 망가뜨린 `label`(경계 ±3 px, 5% 삭제, 3% 클래스 오류, 2% 중복)을 만듭니다. 에이전트에게 `label`을 고치게 하고 `compare_labels`로 점수를 확인합니다.

### 3.9 YOLO 추론

> `D:\models\cell_v3.onnx` 모델 로드해서 지금 이미지만 추론해줘. 검출 수랑 화면 캡처 보여줘.

결과는 새 라벨 폴더 `inference-<모델 이름>`에 저장되고 그 폴더가 활성 라벨 폴더가 됩니다. 원래 라벨로 돌아가려면 라벨 폴더 탭을 직접 바꿉니다(`Ctrl+1`).

## 4. 편하게 쓰는 요령

- **먼저 보여 달라고 하기**: "먼저 보여줘", "dryRun으로"라고 하면 적용 전에 결과를 확인합니다. `find_similar`, `run_template_matching`, `remap_classes`는 기본이 미리보기입니다.
- **목록 대신 개수와 확대**: 박스가 수천 개인 이미지에서는 "개수만", "확대 캡처해서"가 전체 목록보다 빠르고 정확합니다.
- **시각 라벨링과 캡처**: 클라이언트가 MCP의 PNG 이미지 블록을 모델에 전달하면 에이전트가 화면에서 물체를 확인할 수 있습니다. `unchanged: true`이면 같은 `captureId`의 앞선 PNG를 이번 응답의 좌표 매핑과 함께 사용합니다. 앞선 PNG가 없고 시각 판정이 필요하면 `force: true`로 한 번 다시 요청합니다. PNG를 받았지만 윤곽이 불분명하면 좌표가 확인된 항목부터 처리합니다.
- **박스 좌표**: `add_boxes`, `update_boxes`, `get_boxes`는 원본 이미지 픽셀의 경계를 사용합니다. PNG의 픽셀로 위치를 읽었으면 `imageFromCapture`로 `imageX = pngX × scaleX + offsetX` 및 같은 방식의 Y 변환을 적용합니다. 묶음의 각 타일은 `cell.x`와 `cell.y`를 먼저 빼고 해당 `imageFromCell`의 배율과 오프셋을 적용합니다. `read_labels`가 반환하는 정규화 경계는 X에 이미지 너비, Y에 높이를 곱합니다.
- **마음 놓고 되돌리기**: "방금 거 되돌려" 또는 `Ctrl+Z`로 호출 하나씩 되돌립니다. 폴더 전체 변경은 백업으로만 되돌립니다.
- **안전하게 탐색하기**: 왼쪽 레일의 **MCP** 패널에서 "Allow changes"를 끄면 읽기만 합니다. 바로 멈추려면 하단 **Stop**을 누릅니다.
- **작업 중에는 앱을 건드리지 않기**: 입력칸에 입력 중이거나 대화상자가 열려 있으면 에이전트의 변경이 기다립니다(`busy`).

## 5. 사람이 지키는 장치

MCP 패널의 **Permissions**에서 바로 바꿀 수 있습니다(이 PC에 저장되어 다시 켜도 유지).

- **Allow MCP calls**: 끄면 에이전트 호출을 모두 거절합니다(읽기 포함).
- **Allow changes**: 끄면 읽기만 허용합니다(상태, 박스, 캡처). 편집·Refine·자동화는 거절합니다.
- **Live view**(기본 꺼짐): 에이전트가 만드는 과정을 지켜봅니다. Detection에서는 도구가 추가한 박스가 만든 순서대로 하나씩 나타나고(박스당 0.03초, 최대 2초), Segmentation에서는 AI Select·박스 → 마스크가 영역을 찾는 대로 마스크에 그려집니다. 미리보기 실행이면 계산 중에만 보이고 끝나면 사라집니다. 결과와 실행 취소는 꺼져 있을 때와 같고, 박스를 보여 주는 시간만큼 호출이 늦게 끝납니다.
- **Folder-wide changes**: "Ask"(기본, 승인 창) 또는 "Block"(묻지 않고 거절).
- 패널 위쪽의 **Stop / Resume**: 상태 표시줄의 Stop과 같습니다.

패널 제목 아래 한 줄에 연결 상태와 마지막 호출(보낸 에이전트 앱, 도구, 시각)이 보입니다. 마우스를 올리면 앱 버전, 호출 수, 서버 경로가 나옵니다. **Activity**에는 최근 호출 200개(시각, 도구, 결과, 걸린 시간)가 한 줄씩 남고, 줄에 마우스를 올리면 결과 요약이 보입니다.

- **되돌리기**: 에이전트의 도구 호출 하나는 undo 한 단계입니다. 사람 편집과 같은 기록에 쌓이므로 Ctrl+Z로 되돌릴 수 있습니다.
- **승인 대화상자**: 폴더 열기, 폴더 자동 라벨링, 폴더 전체 Refine/Reclass, 클래스 재매핑 적용, 모든 이미지 추론은 앱이 띄우는 Windows 대화상자에서 허락해야 실행됩니다. 거절하면 에이전트는 `declined`를 받습니다.
- **백업**: 폴더 전체를 바꾸는 작업은 앱의 기존 기능과 같이 원본 라벨을 `label/.easy-labeling/` 아래에 백업합니다. 파일을 지우는 도구는 없습니다.
- **작업 중 표시와 Stop**: 에이전트가 일하는 동안 하단 상태 표시줄 가운데에 "Agent working…"이 뜹니다. **Stop**을 누르면 진행 중인 호출을 취소하고, **Resume**을 누를 때까지 앱을 바꾸는 호출을 모두 거절합니다(읽기는 계속 됩니다).
- **사람이 작업 중일 때**: 대화상자가 열려 있거나, 입력칸에 입력 중이거나, 캔버스에서 마우스를 누르고 있거나, 다른 작업이 진행 중이면 앱을 바꾸는 호출은 `busy`를 받고 기다립니다.
- **접근 범위**: 같은 PC의 같은 Windows 사용자만 연결할 수 있습니다(named pipe). 네트워크로는 열리지 않습니다.

## 6. 알아 둘 점

- **긴 결과**: 박스가 수천 개인 이미지에서 결과가 에이전트의 대화창을 채우지 않도록 `get_boxes`, `run_refine`, `run_reclass`, `review_queue`, `find_similar`, `apply_layout`은 목록을 나눠서 돌려줍니다(`offset`/`limit`). 개수(전체, 클래스별, 검수 대상)는 항상 전체 기준입니다. Refine 결과는 검수 대상 박스를 앞에 둡니다.
- **find_similar 설정**: Template Matching Setup의 기본값(회색조, 블러 13, 정확 모드, 최소 점수 0.8)으로 찾고, 기본으로 최대 2000개까지 남깁니다(`maxMatches`로 최대 5000까지). 개수 제한은 이미 박스가 있는 자리를 뺀 새 후보에만 적용되고, 제한에 걸려 빠진 후보가 있으면 결과에 `hitLimit: true`가 붙습니다. `blur`(0이면 끔), `mode`, `searchRegion`, `nmsIou`, `paddingX`·`paddingY`로 바꿀 수 있고(결과의 `settings`가 실제로 쓴 값), `templateImage`로 다른 이미지의 영역을 템플릿으로 씁니다(화면은 그대로). 최소 점수를 고를 때는 한 번 낮은 값(예: 0.5)으로 미리보기를 돌려 `scores.largestGap.suggestedMinScore`를 봅니다.
- **무엇을 쓸지 고르기**: 물체가 아무 데나 놓인 이미지는 `label_rest`(같은 이미지)와 `auto_label_folder`(폴더)입니다. 레이아웃은 박스들의 간격과 개수가 이미지마다 똑같을 때만 맞습니다. 배치가 밀려 끝에서 하나가 잘리거나 새로 들어오면 그만큼 빠지거나 남습니다. 한 CLASS만 더 찾을 때는 `find_similar`입니다.
- **에이전트가 프리셋 만들기**: 대표 이미지에서 박스를 배치하고(`find_similar`·`add_boxes` → `run_refine` → `analyze_boxes`) `save_layout` → `save_template_preset`(레이아웃 프리셋) → 같은 이미지에서 `run_template_matching` 미리보기로 레이아웃이 제자리에 놓이는지, `distinctiveness.margin`이 충분한지 확인 → 표본 몇 장에서 확인합니다. margin이 작으면(반복 패턴) 더 독특한 영역(가장자리, 표시, 다른 모양이 섞인 곳)을 템플릿으로 다시 저장합니다(`overwrite`).
- **좌표**: 박스 좌표는 이미지 픽셀 `{x0, y0, x1, y1}`(테두리 포함, 라벨 파일에 저장되는 값)입니다. `read_labels`만 정규화 좌표(0~1)입니다.
- **추론 결과 위치**: `run_inference`는 결과를 모델 전용 라벨 폴더(`inference-<모델 이름>`)에 쓰고 그 폴더를 활성 라벨 세트로 바꿉니다. 원래 라벨은 바뀌지 않습니다.
- **Reclass 규칙**: 새 폴더의 기본 규칙에도 검사가 켜져 있어서 `run_reclass`가 실제로 클래스를 바꿀 수 있습니다. 에이전트가 `get_refine_settings`로 규칙을 먼저 확인하도록 안내되어 있습니다.
- **시간 초과**: 앱에 대화상자(사람이 연 확인 창 등)가 떠 있는 동안에는 앱이 응답하지 못해 `timeout`이 납니다. 대화상자를 닫고 다시 시키면 됩니다. 시간이 지난 요청은 나중에 실행되지 않고 버려집니다.
- **두 개의 앱**: 창마다 자기 채널로 연결됩니다([1.2](#12-창-여러-개에-에이전트-따로-붙이기-채널)). 기본 등록(인자 없음)은 채널 1의 창, 보통 먼저 띄운 창에 연결됩니다.

## 7. 문제가 생기면

| 메시지 | 원인과 조치 |
|---|---|
| MCP 서버 연결이 끊김 | 앱을 닫으면 MCP 서버도 종료됩니다. 앱을 켜고 에이전트에서 MCP를 다시 연결합니다. |
| `app_not_running` | 앱이 꺼져 있거나 에이전트 기능이 없는 이전 버전입니다. 또는 서버의 채널(`--channel`)에서 듣는 창이 없습니다. 앱을 실행하거나 업데이트하고, MCP 패널의 Channel이 서버 등록과 같은지, 제목 아래 줄이 "Waiting for an MCP client"(초록 점)인지 확인합니다. |
| `version_mismatch` | 앱과 `easy-labeling-mcp.exe`의 연결 방식(프로토콜)이 다릅니다. 등록한 경로가 지금 설치된 앱 폴더인지 확인합니다. |
| `versionWarning` (`app_state`) | 앱과 `easy-labeling-mcp.exe`가 다른 릴리스입니다. 도구가 빠져 있거나 다르게 동작할 수 있으니, 등록한 경로를 지금 설치된 앱 폴더의 것으로 바꿉니다. |
| `busy` | 사람이 앱에서 작업 중입니다. 잠시 뒤 다시 시도합니다. |
| `declined` | 승인 대화상자에서 거절했거나, Stop으로 멈췄거나, MCP 패널의 Permissions에서 막았습니다. 메시지에 어느 것인지 나옵니다. |
| `timeout` | 앱에 대화상자가 떠 있을 가능성이 큽니다. 창을 확인합니다. |
| `no_folder`, `no_image` | 폴더나 이미지가 열려 있지 않습니다. |
