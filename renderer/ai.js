/* 清理助手 Pro · 本地智能问答引擎（完全离线，不联网、不上传）
 * 基于当前选中项的真实扫描数据 + 规则库说明，识别用户意图后生成详细回答。
 * 目标是回答"这个到底能不能删、为什么、删了怎样、怎么恢复"这类追问。
 */
(function () {
  'use strict';

  function fmtSize(n) {
    if (!n || n < 0) return '0 B';
    const u = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0; while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
    return (i >= 3 ? n.toFixed(2) : n >= 100 ? Math.round(n) : n.toFixed(1)) + ' ' + u[i];
  }

  const INTENTS = [
    { key: 'verdict', re: /(能不能删|能删吗|可以删|可删|该不该|要不要删|安全吗|重要吗|删了有事|删掉有事|会影响|风险|放心|可以清|能不能清|能清吗|该不该清)/ },
    { key: 'data', re: /(丢.{0,4}数据|个人文件|我的文件|资料|文档|照片|会不会没|重要文件|聊天记录|账号|密码)/ },
    { key: 'why', re: /(为什么.{0,8}大|怎么.{0,8}大|占.{0,6}空间|占用|多大|占多少|体积|为啥.{0,8}大|哪里占)/ },
    { key: 'delete', re: /(删了会|删除.{0,8}后果|删除.{0,8}影响|删掉.{0,8}会|有什么影响|后果|会怎样|有什么用|删了之后)/ },
    { key: 'restore', re: /(恢复|还原|删错|后悔|找回来|放回去|能找回|补救)/ },
    { key: 'content', re: /(里面|包含|哪些文件|什么文件|子项|内容|都有啥|有什么文件|包括)/ },
    { key: 'handle', re: /(怎么处理|怎么清理|如何清理|正确.{0,4}做法|怎么删|如何删|用什么命令|怎么弄|如何处置|正确方式)/ },
    { key: 'what', re: /(是什么|干嘛|干什么|什么用|作用|什么东西|定义|含义|解释|什么意思|介绍)/ },
  ];

  function detect(q) {
    for (const x of INTENTS) if (x.re.test(q)) return x.key;
    return 'general';
  }

  const RISK_LABEL = { safe: '放心删', caution: '看清楚再删', keep: '别直接删' };

  function ctx(item, detail) {
    const t = item.text || {};
    const paths = (item.paths && item.paths.length) ? item.paths : (item.path ? [item.path] : []);
    const risk = item.risk || 'safe';
    const c = {
      name: item.name || '这一项',
      risk: risk,
      riskLabel: RISK_LABEL[risk] || '确认后再删',
      size: item.bytes ? fmtSize(item.bytes) : (item.noScan ? '—' : '未知'),
      files: item.files || 0,
      path: paths[0] || '',
      what: t.what || '', why: t.why || '', del: t.del || '',
      after: t.after || '', restore: t.restore || '',
      cmd: item.cmd || '', cmdNote: item.cmdNote || '',
      cat: item.cat || '',
      extText: '', childCount: 0, newest: '', measured: '',
    };
    if (detail && !detail.error) {
      c.measured = fmtSize(detail.total);
      c.childCount = detail.children ? detail.children.length : 0;
      if (detail.ext && detail.ext.length) {
        c.extText = detail.ext.slice(0, 6).map(e => (e.ext || '无扩展名') + ' ' + fmtSize(e.bytes)).join('、');
      }
      if (detail.newest) c.newest = new Date(detail.newest).toLocaleDateString('zh-CN');
    }
    return c;
  }

  function join(parts) { return parts.filter(Boolean).join('\n\n'); }

  function answer(question, item, detail) {
    if (!item) return '请先点左侧任意一项，我就能针对它回答你。\n\n比如你可以问我：「这个能删吗？」「为什么占这么大？」「删了会怎样？」';
    const q = String(question || '').trim();
    const c = ctx(item, detail);
    const intent = detect(q);
    const at = c.path ? `\n位置：${c.path}` : '';

    switch (intent) {
      case 'verdict':
        return join([
          `**结论：${c.riskLabel}** —— 「${c.name}」`,
          `本机实测占用 **${c.size}**${c.files ? `，共 ${c.files.toLocaleString()} 个文件` : ''}。${at}`,
          c.risk === 'safe'
            ? '这是**软件自动产生的缓存 / 临时文件**，属于用完就可以丢的数据。删除后软件会在需要时自己重建，通常只是第一次打开稍慢一点，**不会动你的文档、照片、聊天记录这些个人文件**。'
            : c.risk === 'caution'
              ? '这一类**可能混有你的个人数据或设置**（登录状态、下载内容、配置等）。能不能删，取决于里面有没有你还需要的东西。建议先展开看子项逐个确认，别一股脑全选。'
              : '这是**系统或个人关键数据**，直接删可能导致软件出错甚至数据丢失。请务必用下方给的命令或设置界面来处理，不要手动删这个目录。',
          c.del ? `具体影响：${c.del}` : '',
          c.restore ? `后悔药：${c.restore}` : '',
        ]);

      case 'data':
        return join([
          `**会不会丢你的个人文件？—— 基本不会。**`,
          `「${c.name}」${c.size !== '未知' ? `占用 ${c.size}` : ''}，${c.what || '属于软件产生的数据目录'}。`,
          c.risk === 'safe'
            ? '它里面是缓存和临时文件，不是你的资料。删除只影响软件下次加载速度，你的文档、照片、聊天记录、账号密码都存放在别处，不受影响。'
            : c.risk === 'caution'
              ? '这一类**可能包含你的数据**，删除前请展开子项看一眼。里面有你要的东西就取消勾选，或者只删确认没用的子项。'
              : '这一类涉及系统或个人关键数据，**不建议手动删**。请走正确的设置或命令处理，避免丢数据。',
          '另外：所有删除都是先移到暂存区，彻底删除前随时可以还原，等于多一层保险。',
        ]);

      case 'why':
        return join([
          `**为什么占 ${c.size}？**`,
          c.why || '这是长期使用过程中一点点累积起来的。',
          c.measured ? `本机实测：共 ${c.measured}${c.files ? ` / ${c.files.toLocaleString()} 个文件` : ''}。` : '',
          c.extText ? `里面主要是：${c.extText}。` : '',
          c.newest ? `最近一次修改：${c.newest}。` : '',
          '简单说：软件每次运行都会往这里写东西，但很少主动清理，时间一长就滚雪球了。定期清一次是安全的。',
        ]);

      case 'delete':
        return join([
          `**删掉「${c.name}」会怎样？**`,
          c.del || '删除后这个目录会被清空，软件下次需要时会重建。',
          c.after ? `之后会怎样：${c.after}` : '',
          c.risk === 'safe' ? '因为是可再生的缓存，实际影响很小——最多首次打开相关软件时慢一点。' : '',
          c.restore ? `如果后悔：${c.restore}` : '移入暂存区后随时可还原；彻底删除前空间都还在。',
        ]);

      case 'restore':
        return join([
          `**删错了能恢复吗？—— 能。**`,
          c.restore || '移入暂存区的文件随时可以还原。',
          '流程是：勾选 → 点「移入暂存区」（此时文件只是被搬到对应盘的 _清理暂存区，还没真删）→ 确认没问题 → 左侧「暂存区」→ 彻底删除才真正释放空间。',
          '所以在你点「彻底删除」之前，都有后悔药。',
        ]);

      case 'content':
        return join([
          `**「${c.name}」里面是什么？**`,
          c.extText ? `从文件类型看，主要是：${c.extText}。` : '还没展开读取明细。你可以点开这一项，我就能看到里面的具体文件和子目录。',
          c.childCount ? `已读取到 ${c.childCount} 个子项${c.measured ? `，合计 ${c.measured}` : ''}。` : '',
          c.what || '',
          '想看具体某个文件能不能删，可以展开后点开它的子项再问我。',
        ]);

      case 'handle':
        return join([
          `**「${c.name}」怎么处理？**`,
          c.cmd
            ? `这一项不建议直接删目录，请用下面的命令 / 设置来处理：\n${c.cmd}\n${c.cmdNote || ''}`
            : c.risk === 'safe'
              ? '直接勾选这一项 → 底部「移入暂存区」→ 确认没问题后到「暂存区」彻底删除，就能安全释放空间。'
              : '先展开看子项，确认没有你要的东西再勾选删除；不确定的子项可以单独问我。',
          c.del ? `注意：${c.del}` : '',
        ]);

      case 'what':
        return join([
          `**「${c.name}」是什么？**`,
          c.what || '这是系统里的一个数据目录。',
          c.size !== '未知' ? `目前占用 ${c.size}${c.files ? `，共 ${c.files.toLocaleString()} 个文件` : ''}。` : '',
          c.why ? `它变大是因为：${c.why}` : '',
          `我的判断：**${c.riskLabel}**。${at}`,
        ]);

      default:
        return join([
          `关于「${c.name}」，我帮你梳理一下：`,
          c.what ? `**是什么**：${c.what}` : '',
          c.size !== '未知' ? `**占多少**：${c.size}${c.files ? `，${c.files.toLocaleString()} 个文件` : ''}。` : '',
          c.why ? `**为什么占空间**：${c.why}` : '',
          `**结论**：${c.riskLabel}。${c.del ? ` ${c.del}` : ''}`,
          c.restore ? `**恢复**：${c.restore}` : '',
          '你还可以更具体地问我，比如：「为什么这么大」「删了会怎样」「会不会丢我的数据」「怎么恢复」。',
        ]);
    }
  }

  const QUICK = [
    '这个能删吗？', '为什么占这么大？', '删了会怎样？',
    '会不会丢我的数据？', '怎么恢复？', '里面是什么文件？',
  ];

  // 给大模型用的本机上下文（只包含这一项的数据与说明，不含其它隐私）
  function context(item, detail) {
    const c = ctx(item, detail);
    return [
      '你是 Windows 磁盘清理助手「清理助手 Pro」里的 AI 助手，回答要简洁、直接、可执行，用中文。',
      '只能依据下面给出的本机实测数据和规则说明回答，不要编造未提供的路径或数字。',
      '如果风险是「别直接删」，必须明确劝阻手动删除，并给出正确命令或设置路径。',
      '',
      '【当前选中的清理项】',
      `名称：${c.name}`,
      `分类：${c.cat || '未知'}`,
      `路径：${c.path || '未知'}`,
      `风险：${c.riskLabel}`,
      `说明占用：${c.size}${c.files ? '，' + c.files + ' 个文件' : ''}`,
      c.measured ? `实测大小：${c.measured}` : '',
      c.newest ? `最近修改：${c.newest}` : '',
      c.extText ? `主要文件类型：${c.extText}` : '',
      `是什么：${c.what || '（无）'}`,
      `为什么占空间：${c.why || '（无）'}`,
      `删了会怎样：${c.del || '（无）'}`,
      `怎么恢复：${c.restore || '（无）'}`,
      c.cmd ? `正确处理命令：${c.cmd}` : '',
      c.cmdNote ? `命令说明：${c.cmdNote}` : '',
      '',
      '请用 3~6 句简短段落回答，不要用 Markdown 表格。',
    ].filter(Boolean).join('\n');
  }

  // 把轻量标记转成 HTML：**加粗** + 换行
  function render(text) {
    const esc = s => String(s).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
    return esc(text).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/\n/g, '<br>');
  }

  window.AI = { answer, detect, render, quick: QUICK, context };
})();
