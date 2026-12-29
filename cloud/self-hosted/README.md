# Orca Mobile 自托管中转

用于一台桌面主机和多部已配对手机。Android 使用原版 Orca Mobile。桌面和手机均无需登录 Orca Cloud。已有的局域网配对不会自动改地址，首次使用需扫新的二维码。

手机通过公网 WebSocket 连接 Linux 上的 Nginx。Nginx 仅将指定路径的升级请求转至服务器回环端口 17668。桌面通过 OpenSSH 主动建立反向隧道，按本机 Orca 的运行时元数据查找当前端口。设备凭证、会话密钥和任务仍由 Orca 两端管理。中转不会保存任务或替离线电脑执行任务，也不提供系统推送服务。

## 在已配置的 Mac 上使用

打开 Orca，保持 Mac 唤醒，在本地终端运行

```sh
~/.orca-mobile/pair.command
```

在手机关闭 Wi-Fi，打开 Orca Mobile 的 Pair，扫描终端二维码。若二维码折行，可放大终端再运行，或在手机配对页粘贴输出的完整链接。二维码和链接均可授权设备操作电脑，请勿上传或转发。若手机已保存同一台电脑，使用重新配对。后续重连无需再扫。可在桌面设置的 Mobile 页面撤销设备。

检查公网 WebSocket 和后台服务

```sh
node ~/.orca-mobile/mobile.mjs check
launchctl print "gui/$(id -u)/local.orca.mobile-tunnel"
```

check 只验证 WebSocket 握手。扫码成功后在手机查看工作区和自动化任务，才可确认设备授权已完成。若握手失败，检查服务器 TCP 443 入站、SSH 别名、桌面是否在运行、Orca 的 IPv4 WebSocket 监听及网络对明文 WebSocket 的限制。

## 在手机上处理 Mac 隐私请求

更新并启动 Mac 端 Orca，在 Orca Mobile 里退出并重新打开已配对的这台 Mac，让手机加载新界面。直接配对的设备在前台连接时，可在会话列表、工作区或其他会话顶部看到这台 Mac 的权限提醒。自建中转沿用同一条端到端加密连接。仅接收提醒无需开启屏幕共享。

macOS 负责确认“访问其他 App 的数据”等系统请求。要在手机上操作原始弹窗，请在离开 Mac 前完成一次设置。

1. 在 Mac 的“系统设置 → 通用 → 共享”中打开[屏幕共享](https://support.apple.com/zh-cn/guide/mac-help/mh11848/mac)。将“允许访问”设为“仅这些用户”，只添加自己的 Mac 账户。保持单独的 VNC 密码和任何人请求控制选项关闭。系统共享服务可能对局域网开放，请勿将 5900 端口映射到公网。
2. 有请求时，在手机上点“查看并处理”。核对主机名称，使用获准共享屏幕的 Mac 账户登录。登录会显示整个桌面，初始仅可查看。Orca 不保存账户密码。
3. 核对原始弹窗的应用和权限范围。可点“放大和拖动”调整视野。点“启用操作”后，触摸可以控制整个 Mac 桌面。仅在确认目标后点原始弹窗上的按钮。若看不到弹窗、系统要求本地确认或无法远程点击，请在 Mac 上处理。
4. 关闭查看器、手机离开前台、断开连接或收到请求结束事件时退出本次查看。每次连接上限两分钟。系统屏幕共享开关仍由你管理，可随时在“共享”中关闭。

提醒来自当前用户的 macOS 隐私日志，涵盖归属于 Orca 或其辅助进程的 App 数据、完全磁盘访问、桌面、文稿和下载目录请求。重连时尝试恢复最近 15 分钟的记录。日志缺失或格式变化可能造成遗漏或延迟。超时仅表示状态未知，请以 Mac 原始弹窗为准。手机后台、未打开该主机或 Mac 休眠时没有实时提醒。中转服务器无需接收系统日志或新增端口。

## macOS 空闲与合盖保活

两种模式独立开关。普通模式通过 caffeinate 阻止空闲休眠。合盖模式通过 pmset 临时设置系统级 SleepDisabled，可能影响手动睡眠。两者都不要求屏幕常亮。合盖时仍会发热和耗电，保持通风，装包前先关闭合盖模式并确认已恢复休眠。

首次启用合盖模式请在本机终端运行以下命令，在 sudo 提示时输入本机管理员密码。授权只用于安装由系统管理的本机辅助程序，不添加免密 sudo 规则。仅安装时的用户可以请求保活。

```sh
~/.orca-mobile/lid-on.command
```

等待约 10 秒再检查。只有出现 `SleepDisabled=1 requested=1 owned=1` 才表明 Orca 已接管合盖保活。若原先已禁止休眠，程序保留外部设置，显示 owned=0。首次使用请在通风处实际合盖并在手机确认连通。

```sh
~/.orca-mobile/power-status.command
~/.orca-mobile/lid-off.command
```

中转每 5 秒检测 Orca 进程、电池和系统热状态。电量不高于 20%、热状态达到 serious 或 critical、读数不可用或 Orca 退出时，释放本工具的两种保活。条件恢复后按开关自动恢复。合盖模式要求续期，进程意外退出后约 20 至 25 秒过期。若电脑已睡眠，需先唤醒才能恢复连接。中转重连期间保活，不要求手机持续在线。

普通空闲模式可单独开启或关闭

```sh
node ~/.orca-mobile/mobile.mjs awake-on
node ~/.orca-mobile/mobile.mjs awake-off
```

卸载系统辅助程序前先运行 lid-off。下列命令移除系统服务并恢复由它修改的电源设置。若系统服务损坏且确认 SleepDisabled 是本工具设置的，可用 `sudo /usr/bin/pmset -a disablesleep 0` 紧急恢复。

```sh
sudo /bin/bash ~/.orca-mobile/power-admin.sh uninstall
```

macOS 安装包中的脚本和说明位于 `Orca.app/Contents/Resources/self-hosted`。更新桌面后，可从该目录运行 `bash install-mac.sh` 刷新已配置的本机服务，保留路由和防休眠设置。已安装的系统辅助程序需要单独更新，可在关闭合盖模式后运行 `sudo /bin/bash ~/.orca-mobile/power-admin.sh install`。源码安装需要 Xcode Command Line Tools。

## 在自己的服务器上部署

桌面需有 Node.js 24+、OpenSSH 和 Orca CLI。Linux 服务器需有 Docker，443 与 17668 空闲。确认 SSH 主机指纹已受信且允许反向转发，GatewayPorts 保持 no。建议隧道使用只允许回环转发至 17668 的独立 SSH 账号，部署使用有 Docker 权限的管理账号。以下命令在本目录执行，替换 SSH 别名和示例 IP。

```sh
node mobile.mjs init relay-tunnel ws://203.0.113.10:443
ssh relay-admin 'install -d -m 700 /opt/orca-mobile'
scp ~/.orca-mobile/nginx.conf install.sh relay-admin:/opt/orca-mobile/
ssh relay-admin 'cd /opt/orca-mobile && sh install.sh'
```

init 只执行一次，随机路径保存在本机 ~/.orca-mobile/relay.json。render 可从该配置重新生成 nginx.conf。部署脚本使用 Linux 主机网络，可传入已审核的 Nginx 镜像摘要作为第一个参数。公网仅需开放 TCP 443。不要公开 17668 或 Orca 本机端口。单个入口仅支持一台桌面同时占用该隧道。

默认模板在 443 使用 ws 明文传输。Orca 原生端到端加密保护 RPC 内容，但网络可见 WebSocket 路径、通信时间和流量大小，且可干扰连接。随机路径不能替代设备认证。有可信证书时优先使用 wss，须自行在入口终止 TLS 并将升级请求转交给仅监听内部地址的 Nginx，修改 relay.json 中的 origin 后重新配对。不要只更改 URL 协议。

macOS 使用默认配置时运行以下命令安装登录自启。安装时使用的 node 路径需长期可用。

```sh
bash install-mac.sh
```

其他平台可在一个终端运行 node mobile.mjs start，另一个终端运行 node mobile.mjs pair。可通过 ORCA_USER_DATA_PATH 选择本机配置目录，ORCA_CLI 指定可执行文件，ORCA_MOBILE_DIR 指定中转配置目录。使用默认配置的 Mac 安装器固定使用 ~/.orca-mobile。SSH 断开会退避重试，最长间隔 30 秒。

## 停用

```sh
launchctl bootout "gui/$(id -u)/local.orca.mobile-tunnel"
rm "$HOME/Library/LaunchAgents/local.orca.mobile-tunnel.plist"
ssh relay-admin 'docker rm -f orca-mobile'
```

前台运行时用 Ctrl+C 停止。停用隧道后，请在 Orca 中单独撤销不再需要的设备授权。配置保留在本机 ~/.orca-mobile 和服务器 /opt/orca-mobile。
