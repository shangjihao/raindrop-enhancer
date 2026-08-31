# Raindrop Video Enhancer

一个适用于 Chrome 和 Edge 的 Manifest V3 浏览器扩展。它会在 Bilibili 和 YouTube 的视频列表中：

- 按 Bilibili BV 号或 YouTube Video ID 识别 Raindrop 中已有的视频收藏；
- 在卡片左上角显示蓝底白勾收藏标记；
- 有笔记时显示黄色提示点，悬停可阅读完整笔记；
- 笔记预览支持 GitHub Flavored Markdown，并对生成的 HTML 做白名单清理；
- 点击标记后可编辑并保存笔记；
- 未收藏的视频在卡片悬停时显示“+”，点击后静默保存到“未分类”。

支持的页面包括 Bilibili UP 主投稿页、收藏夹详情页，以及 YouTube 首页、搜索、订阅、频道视频、播放列表、观看页推荐和 Shorts 列表等包含视频卡片的页面。

## 安装

1. 打开 Raindrop 的 [集成设置](https://app.raindrop.io/settings/integrations)，创建应用并复制 Test token。
2. Chrome 打开 `chrome://extensions`；Edge 打开 `edge://extensions`。
3. 开启“开发者模式”。
4. 选择“加载已解压的扩展程序”，选择本项目目录。
5. 点击工具栏中的扩展图标，粘贴 Token 并保存。
6. 刷新已经打开的 Bilibili 或 YouTube 页面。

Token 使用 `chrome.storage.local` 保存在当前浏览器，不会通过浏览器同步。扩展还会限制内容脚本直接读取该存储；对 Raindrop 的请求统一由后台 Service Worker 发起。

Markdown 解析使用随扩展本地打包的 [Marked](https://marked.js.org/)，许可证见 `src/vendor/marked.LICENSE.md`。扩展不会执行笔记中的 HTML、脚本或事件属性。

## 匹配与缓存

- Bilibili 按 `BV[0-9A-Za-z]{10}` 匹配，忽略跟踪参数；新收藏保存为 `https://www.bilibili.com/video/BVID/`。
- YouTube 按 11 位 Video ID 匹配，兼容 `watch`、`youtu.be`、`shorts`、`live` 和 `embed` 链接；新收藏保存为 `https://www.youtube.com/watch?v=VIDEO_ID`。
- 同一平台、同一视频 ID 存在多条记录时，使用 `created` 最新的一条。
- Raindrop 视频索引缓存 5 分钟，创建收藏和修改笔记后会立即更新当前缓存。
- 页面查询失败时不会插入任何标记；Token 和连接诊断只显示在扩展弹窗中。

## 开发检查

```bash
npm test
npm run check
```
