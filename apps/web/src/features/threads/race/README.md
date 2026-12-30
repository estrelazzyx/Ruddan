# 子对话中的多方案竞速

从项目主对话的「子对话」面板、快找或 `/race` 进入。入口复用主子对话的权限，不另起一个脱离项目的页面。普通委派、竞速和主对话各自保存草稿。切换到新建竞速不会直接启动智能体。

服务通过 `race.list` 返回可查看的记录与暂不可发起的原因。`race.create` 复用同一个请求号核对不确定的结果。显示 `race.compare` 的实时差异时，先选两边都改过的文件。后续回合改变了原任务时，能恢复的旧版本仅供对照。

保存分两个步骤。`race.publishPlan` 核对被选方案的实际文件版本、目标分支、远端和钩子，颁发短时票据。`race.publish` 只在本机用户再次确认后调用。切换选项或放弃确认时撤回票据。遇到结果不确定，先重新读取记录，不自动重推。

## 交互和验收

1. 从「子对话」点 `[data-race-open]` 进入。没有记录时直接显示表单。有记录时点 `[data-race-new]`。任务为 `[data-race-prompt]`，标题选填 `[data-race-title]`。候选按 `[data-race-candidate="0"]`、`[data-race-candidate="1"]` 排序，优先两个不同的智能体。每行复用 `[data-model-picker]`，可以选择账号、模型与强度。
2. `[data-race-start]` 先到费用与目录核对。确认 `[data-race-confirm-start]` 才能创建。主对话和普通委派草稿不会自动发出。
3. `[data-race-id]` 表示选择查看的方案组，`[data-race-compare]` 刷新。打开 `[data-race-lane="任务号"] [data-race-pick]` 后检查 `[data-race-diff]`。选择只用于当前对比。
4. `[data-race-remote]` 默认保存到本机。核对 `[data-race-plan]` 后，`[data-race-cancel]` 放弃票据，`[data-race-publish]` 才执行实际发布。成功看 `[data-race-published]`，错误看 `[data-race-error]`。远程设备无发布入口，控制设备可以创建。
