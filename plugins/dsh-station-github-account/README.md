# Station GitHub 账号直接注入

适用于提供 stationGitHubAccount 服务的 Ghost DSH Station。启用时替换账号解析方法，停用时恢复。无需更换 Station。

按会话目录的 `.ghswitch` 选择账号，标准链接工作树缺少声明时继承主工作区。无有效声明时沿用原环境。不会启动 Git，也不检查声明是否被 Git 跟踪。仅在信任的工作区启用，执行命令前核对仓库指定的账号。

在本目录用临时目录打包，复用 Station 的账号解析源码。

```sh
stage=$(mktemp -d)
cp package.json index.mjs cordis.patch.yml README.md ../../macos-launcher/runtime/station-github-account.mjs "$stage/"
npm pack "$stage" --ignore-scripts
```
