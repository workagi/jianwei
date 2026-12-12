# 见微内容和事件样本

两批样本由不同的编写者独立构造，采用虚构场景，未使用线上账号或模型回执。先写样本、记录文件散列，再对同一份输入运行两版程序。七种内容类型均衡分布，标签只检查明确列出的项。两批均未标注读者准入。事件样本各有一半应归并，只根据标题、来源、标签和时间判断同一阶段的同一次发生，不含模型提取字段。

- `development` 原来用于第一次盲测。看过结果后用于改进规则和回归测试。为保留原始字节，事件行仍标有初始的 `split=holdout`。以文件目录区分两批，运行时不要按行内 split 混合筛选。
- `holdout` 首次查看前，分类和事件匹配代码已固定在 `de99245`。本轮未按这批结果改规则。此后材料已经公开，再调规则时应新建独立样本。
- 默认的 `content-rule-evaluation.json`、`event-pairs.example.jsonl` 和已有实际报道样本保持原样。不同批次各自报告。样本量小，不能据此推断线上比例。

| 目录 | 内容篇数 / 事件对数 | 文件 | SHA-256 |
| --- | ---: | --- | --- |
| development | 35 | content.synthetic.json | b277b5153e597147ad5c54f56c9f3c316ce53d05f5a6a629da227eef0d3a61d8 |
| development | 18 | events.synthetic.jsonl | 8c56345166cb6fa0e548a262dc4e4bb144016cc6e6ee0332c70e67ae5d47e6f2 |
| holdout | 42 | content.synthetic.json | b829a18d0aebe1ffd9435e0441a806aeb91af0983c6f69bfcdd020082cf44a3f |
| holdout | 20 | events.synthetic.jsonl | a66253b778906e6d59b01062e7a818112f105988b9ea6f723e941ea30557d5f3 |

在仓库根目录执行，JSON 输出写入标准输出，诊断信息写入标准错误。

```sh
pnpm --silent content:evaluate
pnpm --silent event:evaluate --strict
for dataset in development holdout; do
  pnpm --silent content:evaluate --gold "tests/fixtures/quality/$dataset/content.synthetic.json"
  pnpm --silent event:evaluate --gold "tests/fixtures/quality/$dataset/events.synthetic.jsonl"
done
```

内容输入为非空 JSON 数组，每项需有唯一的 id、平台 platform、正文 bodyText 和至少一个预期。可选预期有 expectedContentType、requiredTopicTags、forbiddenTopicTags、expectedReaderVisible。旧字段 expectedTopicTags 与 requiredTopicTags 二选一。自带样本的 CI 底线不应用到外部文件。事件报告分别统计误合并和漏合并，传入 `--strict` 遇到任一错例即失败。
