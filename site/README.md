# 官网静态站

ManageAPI 的产品官网。纯 HTML / CSS / JS，没有依赖、没有构建步骤。

## 本地预览

直接双击 `index.html`，或起一个静态服务：

```bash
python -m http.server 8000 -d site   # 或直接双击 index.html
```

改完刷新浏览器即可。

## 目录

```
site/
  index.html            中文单页：Hero / 能力 / 界面 / 快速开始 / 开源 / 贡献者 / FAQ
  en.html               英文单页，与 index.html 结构一致，右上角互切
  contributors.html     旧地址跳转到 index.html#contributors
  contributors-en.html  旧地址跳转到 en.html#contributors
  style.css             配色与 web/style.css 同源，改产品配色时同步这里
  main.js               主题切换、界面 Tab、复制按钮、GitHub 数据
  contributors.js       拉取 GitHub 贡献者与 Star 数（失败用页面快照）
  assets/               截图（中文/英文 × 浅色/深色，WebP）
```

## 截图

`assets/shot-<页面>-<light|dark>.webp` 由 `.test/capture-shots.mjs` 抓取后转码：

- 浅色：`node .test/capture-shots.mjs`，输出到 `docs/`
- 深色：`SHOT_THEME=dark SHOT_OUT=<目录> node .test/capture-shots.mjs`

用 Python + Pillow 转 WebP（quality 82），单张控制在 100KB 以内。

## 部署

只上传 `site/` 目录即可，服务器不需要 Node。

- **静态托管**：把 `site/` 设为发布目录
- **自己的服务器（Caddy）**：

  ```caddy
  manageapi.example.com {
      root * /srv/manageapi-site
      file_server
      encode zstd gzip
  }
  ```

- 不建议把网关 daemon 部署到公网；这里只放静态页面

## 注意

- 不往 `site/` 放任何 `db.json`、`master.key`、真实 Key 或用量数据
- QQ 群跳转统一使用群分享短链 `https://qm.qq.com/q/C5dCg2ZL4k`；换群或换链接时全局替换这一处
- 首页的 Star / Issue 数是快照值，联网时会用 GitHub API 覆盖；离线时保持快照
- CSS / JS 引用带 `?v=0.6.1-2` 版本号，用来绕过 CDN 旧缓存；改了 `style.css` / `main.js` / `contributors.js` 后记得同步改版本号（或发版时一起改）
- 部署后如果页面样式像没加载，多半是 CDN（Cloudflare）缓存了旧资源：清一下缓存，或等 `Cache-Control: max-age=14400` 过期
- `package.json` 的 `files` 只包含 `core`、`daemon`、`web`，`site/` 不会进 npm 包；
  Release 打包时按需指定目录即可（例如 `git archive HEAD core daemon web package.json README.md README.en.md LICENSE`）
