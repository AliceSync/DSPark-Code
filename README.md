# DSPark Code

用 OpenAI 兼容接口为 VS Code 提供行内补全和编辑预览。

## 快速开始

1. 在 VS Code 1.100 或更高版本中选择「从 VSIX 安装」，打开受信任的项目。
2. 点击状态栏「选择模型」，输入 API 根地址，例如 `https://api.openai.com/v1` 或 `http://127.0.0.1:1234/v1`。需要密钥时，选择「设置密钥并重新同步」。
3. 聊天模型使用默认接口。Mellum 等 FIM 模型请在「选择补全接口」中选「文本补全 / FIM」。
4. 运行「DSPark Code: 测试生成」核对请求路径。编辑时按 **Tab** 接受建议，按 **Esc** 忽略。

再次选择时直接显示历史。点击刷新按钮可重新[同步模型](https://developers.openai.com/api/reference/resources/models/methods/list/)。如果接口不提供模型列表，可在用户设置中指定 `model`。

## 用户设置

```json
{
  "dspark.config": {
    "baseUrl": "http://127.0.0.1:1234/v1",
    "api": "chat",
    "model": "my-code-model"
  }
}
```

| `api` | 生成接口 | 适用场景 |
| --- | --- | --- |
| `chat`（默认） | [`/chat/completions`](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create/) | 聊天模型 |
| `responses` | `/responses` | 支持 Responses 的模型 |
| `completions` | [`/completions`](https://developers.openai.com/api/reference/resources/completions/methods/create/) | 文本补全和 FIM，`fimTemplate` 可选 `auto`、`plain`、`qwen`、`mellum`、`seed` |

如果升级后 `api` 被标记为不允许，保存用户设置并运行 `Developer: Reload Window`。在「补全诊断」中核对当前窗口的插件版本和接口。

- 「设置 API 密钥」使用 VS Code 安全存储。`apiKey` 可直接填入明文密钥，设为 `""` 强制匿名。
- `nextEdit.enabled` 默认关闭。开启后运行「预览下一处修改」，确认后才写入。`completions` 模式下，编辑预览需要 `/chat/completions`。

## 隐私

补全会把光标附近的代码、文件名和相关文件片段发送到所配置的地址。仅回环地址允许 HTTP。远程工作区从远程主机发起请求。

插件不记录代码和生成内容到磁盘，不发送遥测。服务端的数据保留规则由服务提供方决定。可用 `.dsparkignore` 排除文件，或设置 `"retrieval": false` 关闭跨文件检索。

## 构建与发布

使用 Node.js 24 和 Python 3，在项目根目录运行以下命令。

```sh
npm ci --ignore-scripts
npm test
npm run package
```

产物位于 `dist/`。在 GitHub 的 **Actions → Build or Release VSIX → Run workflow** 中[手动运行](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/manually-run-a-workflow)。

- 默认仅测试、打包，生成 `dspark-code-vsix` 构建产物。
- 勾选「创建版本标签并发布 GitHub Release」后，工作流按 `package.json` 的版本为本次构建的提交打标签（如 `v0.4.1`），并发布 VSIX、`SHA256SUMS` 和 `CONTENTS.txt`。已有同名标签时停止发布。

[MIT License](LICENSE)
