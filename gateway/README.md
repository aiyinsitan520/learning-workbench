# 学习工作台手机入口

网关只监听本机，Tailscale Funnel 负责公网 HTTPS。手机打开公网地址后输入访问密码。连续输错会暂时锁定，登录有效期为 30 天。可打开 `/logout` 退出。

## 启动

将手机静态文件部署到上游的 `app/public/` 后，用 Node 18 或更新版本启动网关。上游工作台按它自己的 Node 版本要求运行。

```bash
LW_PUBLIC_ORIGIN=https://<your-host>.ts.net \
LW_UPSTREAM=http://127.0.0.1:17322 LW_PORT=17330 node gateway/server.mjs
```

`LW_PUBLIC_ORIGIN` 使用完整的入口地址，末尾省去斜杠。网关会在配置目录读取 `password.json`，首次启动生成权限为 600 的 `secret`。默认配置目录是 `~/.config/lw-mobile-gateway`。本地测试可用 `LW_CONFIG_DIR` 指定临时目录。

## 更换访问密码

在 Bash 中运行下面的命令，终端会隐藏输入。密码通过标准输入传给 Node。操作完成后重启手机网关服务，使新密码生效。下面的命令会同时换掉会话密钥，旧登录将在网关重启后失效。

```bash
(
  umask 077
  mkdir -p ~/.config/lw-mobile-gateway
  read -rsp '新访问密码：' lw_new_password
  printf '\n'
  [ -n "$lw_new_password" ] || exit 1
  printf '%s' "$lw_new_password" | node -e '
    const fs = require("node:fs");
    const { randomBytes, scryptSync } = require("node:crypto");
    const dir = require("node:path").join(require("node:os").homedir(), ".config/lw-mobile-gateway");
    const salt = randomBytes(16);
    const config = { algo: "scrypt", N: 32768, r: 8, p: 1, keylen: 32 };
    const hash = scryptSync(fs.readFileSync(0), salt, config.keylen, { ...config, maxmem: 128 * 1024 * 1024 });
    function replace(name, value) {
      const temp = dir + "/." + randomBytes(12).toString("hex");
      fs.writeFileSync(temp, value, { mode: 0o600, flag: "wx" });
      fs.renameSync(temp, dir + "/" + name);
    }
    replace("password.json", JSON.stringify({ ...config, salt: salt.toString("base64"), hash: hash.toString("base64") }));
    replace("secret", randomBytes(32));
  '
)
```

如果使用 VPS 上安装的用户服务，执行 `systemctl --user restart lw-mobile-gateway`。

## 验收

以 Node 24 运行 `node --test gateway/server.test.mjs`。浏览器验收另需 Playwright 和 Chromium，运行 `LW_PLAYWRIGHT_MODULE=/path/to/playwright/index.mjs node --test gateway/mobile.test.mjs`。如需指定已有 Chrome 或 Chromium，可同时设置 `LW_CHROMIUM_PATH`。两套验收会各自创建、填充和删除临时数据库。

## VPS 上的版本记录和回退

`git log -2 --oneline` 可查看最近两次提交，`git diff 9e45d84 HEAD -- app/public gateway` 可查看第一次验收后的改进。若要撤销第二次提交，可在本地用 `git revert <第二次提交号>` 新增一条回退记录。

当前容器使用的发布目录是 `~/.local/share/learning-workbench/unify-20261124T024047Z/release/app/public/`。回退代码后，将该版本的 `app/public/m.html`、`m.css`、`m.js` 复制到此目录，并将 `gateway/server.mjs` 复制到 `~/.local/share/lw-mobile-gateway/server.mjs`。随后执行 `systemctl --user restart lw-mobile-gateway`。这会重新加载手机入口代码，数据库和登录配置沿用当前文件。

发布时可在暂存目录里用 `touch -r <发布目录>/index.html <暂存的手机文件>` 沿用原修改时间，再移入发布目录。桌面版根据整个目录的最新修改时间判断是否刷新。
