/* 清理助手 Pro · 本地智能问答引擎（本地规则引擎：完全离线，不联网、不上传）
 * 基于当前选中项的真实扫描数据 + 规则库说明，识别用户意图后生成详细回答。
 * 目标是回答"这个到底能不能删、为什么、删了怎样、怎么恢复"这类追问。
 *
 * 同时可在主进程 require（UMD）：本地开放接口与「协同模式」都用同一套规则产出
 * 「本地判定」，再交给大模型在这套结论框架内做深度解读。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.AI = api;
})(typeof window !== 'undefined' ? window : null, function () {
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

  /* ---------- 单项问答 ---------- */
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

  /* ---------- 整体问答（没选中任何项时，针对整盘扫描结果） ---------- */
  const GINTENTS = [
    { key: 'releasable', re: /(能清|能释放|可释放|清理多少|释放多少|省多少|腾出|总共|一共|合计|多少空间|多大空间|能省)/ },
    { key: 'which', re: /(哪些.{0,8}(能|可以|放心|安全).{0,4}(删|清)|放心删|可删|推荐.{0,4}删|安全(的)?项|先删哪|优先)/ },
    { key: 'biggest', re: /(最占|最大|占用最多|占最多|哪个大|哪些大|排名|前几|top|大头)/i },
    { key: 'how', re: /(怎么清|如何清|怎么处理|从哪开始|步骤|怎么做|建议|一键|开始清)/ },
    { key: 'risk', re: /(会丢|丢数据|安全吗|风险|误删|后悔|恢复|会不会出事)/ },
  ];
  function gDetect(q) {
    for (const x of GINTENTS) if (x.re.test(q)) return x.key;
    return 'overview';
  }

  function answerGlobal(question, items, drive) {
    const all = (items || []).filter(it => it && !it.missing);
    if (!all.length) {
      return '还没有可用的扫描结果。\n\n请先点顶部的「重新扫描」，等扫描完成后再问我。\n扫完之后我可以告诉你：总共能释放多少、哪些可以放心删、哪一项最占空间、该怎么一步步清理。';
    }
    const sized = all.filter(it => (it.bytes || 0) > 0).sort((a, b) => (b.bytes || 0) - (a.bytes || 0));
    const safe = sized.filter(it => it.risk === 'safe');
    const caution = sized.filter(it => it.risk === 'caution');
    const keep = all.filter(it => it.risk === 'keep');
    const sum = arr => arr.reduce((a, it) => a + (it.bytes || 0), 0);
    const allSum = sum(sized), safeSum = sum(safe), cautionSum = sum(caution);
    const driveText = drive ? `${String(drive).toUpperCase()}: 盘` : '当前磁盘';
    const listed = sized.filter(it => (it.files || 0) > 0).length;
    const nameLine = (it, i) => `${i + 1}. 「${it.name}」${fmtSize(it.bytes)}（${RISK_LABEL[it.risk] || '确认后再删'}）`;
    const top = (arr, n) => arr.slice(0, n).map(nameLine).join('\n');
    const q = String(question || '').trim();
    const intr = gDetect(q);
    const head = `本次扫描了 ${driveText} 的 ${all.length} 个清理项（其中 ${listed} 项实际占空间），合计 **${fmtSize(allSum)}**。`;

    switch (intr) {
      case 'releasable':
        return [
          `**${driveText} 一共能安全释放约 ${fmtSize(safeSum)}。**`,
          head,
          `· **放心删 ${safe.length} 项**：${fmtSize(safeSum)}（软件缓存/临时文件，删了会自动重建，不丢个人数据）`,
          `· **看清楚再删 ${caution.length} 项**：${fmtSize(cautionSum)}（可能混有个人数据，要逐个确认）`,
          `· **别直接删 ${keep.length} 项**：需要走系统设置或命令处理`,
          safe.length ? `最值得先清的几项：\n${top(safe, 5)}` : '目前没有可一键清理的放心删项。',
          '想动手可以直接点顶部「一键智能清理」，它只会把「放心删」项移入暂存区，还能还原。',
        ].join('\n\n');

      case 'which':
        return [
          `**可以放心删的有 ${safe.length} 项，合计 ${fmtSize(safeSum)}：**`,
          safe.length ? top(safe, 8) : '（这次扫描里没有标记为「放心删」的项）',
          caution.length ? `另外有 ${caution.length} 项（${fmtSize(cautionSum)}）是「看清楚再删」，比如：${caution.slice(0, 3).map(it => '「' + it.name + '」').join('、')}。这些可能含你的登录状态或下载内容，别一键全选。` : '',
          '不确定某一项能不能删？在左侧点开它，再到「问 AI」里问我，我会结合它的实测数据回答。',
        ].join('\n\n');

      case 'biggest':
        return [
          `**占空间最大的 ${Math.min(5, sized.length)} 项：**`,
          top(sized, 5),
          '想看清某一大项里到底是什么，点开它展开子目录，或者选中后问我「为什么这么大」「能不能删」。',
        ].join('\n\n');

      case 'how':
        return [
          `**${driveText} 清理步骤建议：**`,
          `1. **先清放心删项**：共 ${safe.length} 项、${fmtSize(safeSum)}。最省事的是直接点顶部「一键智能清理」，它们会先移入暂存区。`,
          `2. **再看「看清楚再删」项**：共 ${caution.length} 项、${fmtSize(cautionSum)}。点开逐项确认，只勾你不需要的。`,
          `3. **「别直接删」的 ${keep.length} 项**：不要手动删目录，按展开说明里的命令或设置界面处理。`,
          '4. **确认无误后**：到左侧「暂存区」点「彻底删除全部」，这时空间才真正释放；在那之前随时能还原。',
          safe.length ? `可以优先从这几项开始：\n${top(safe, 3)}` : '',
        ].join('\n\n');

      case 'risk':
        return [
          '**不会丢个人数据 —— 前提是按风险分级来。**',
          '· 「放心删」是软件缓存/临时文件，删了自动重建；\n· 「看清楚再删」可能混有你的账号、下载内容或配置，要展开确认；\n· 「别直接删」是系统或关键数据，只按给出的命令/设置处理。',
          '另外所有删除都是**先移入各盘的 _清理暂存区**，在「暂存区」点彻底删除前都能还原，误删也能找回来。',
        ].join('\n\n');

      default:
        return [
          `**${driveText} 扫描总览**`,
          head,
          `· 放心删：${safe.length} 项，${fmtSize(safeSum)}`,
          `· 看清楚再删：${caution.length} 项，${fmtSize(cautionSum)}`,
          `· 别直接删：${keep.length} 项（需按说明用命令/设置处理）`,
          sized.length ? `占空间前 ${Math.min(3, sized.length)} 项：\n${top(sized, 3)}` : '',
          '你可以接着问我：「总共能释放多少空间？」「哪些可以放心删？」「该怎么清理？」或者点左侧某一项，让我逐项分析。',
        ].join('\n\n');
    }
  }

  const QUICK = [
    '这个能删吗？', '为什么占这么大？', '删了会怎样？',
    '会不会丢我的数据？', '怎么恢复？', '里面是什么文件？',
  ];
  const QUICK_GLOBAL = [
    '总共能释放多少空间？', '哪些可以放心删？', '什么最占空间？', '该怎么清理？',
  ];

  /* ---------- 给大模型用的本机上下文（只包含这一项的数据与说明，不含其它隐私） ---------- */
  function context(item, detail, localAnswer) {
    const c = ctx(item, detail);
    const base = [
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
    ];
    if (localAnswer) {
      return base.concat([
        '',
        '【本地规则引擎的初判（已基于本机实测数据生成，作为你的事实基准）】',
        String(localAnswer),
        '',
        '【协同要求】',
        '1. 上面初判里的「结论 / 风险等级 / 能不能直接删 / 正确处理命令」是硬结论，不得推翻、弱化或含糊化；',
        '2. 你的任务是在这个结论框架内做更深入的解读：讲清原因、删除后的具体影响与适用场景、给出更细更稳妥的操作步骤；',
        '3. 如果初判有明显遗漏，可以补充说明，但必须保持风险等级一致，不得建议直接手动删除标记为「别直接删」的目录；',
        '4. 不要逐字复述初判全文，要在此基础上补充新信息，控制在 6 句以内。',
      ]).join('\n');
    }
    return base.filter(Boolean).join('\n');
  }

  function contextGlobal(items, localAnswer, drive) {
    const all = (items || []).filter(it => it && !it.missing);
    const sized = all.filter(it => (it.bytes || 0) > 0).sort((a, b) => (b.bytes || 0) - (a.bytes || 0));
    const sum = (arr) => arr.reduce((a, it) => a + (it.bytes || 0), 0);
    const safe = sized.filter(it => it.risk === 'safe');
    const caution = sized.filter(it => it.risk === 'caution');
    const keep = all.filter(it => it.risk === 'keep');
    const lines = [
      '你是 Windows 磁盘清理助手「清理助手 Pro」里的 AI 助手，回答要简洁、直接、可执行，用中文。',
      '只能依据下面给出的本机扫描数据回答，不要编造未提供的路径或数字。',
      '',
      `【当前扫描结果 · ${drive ? String(drive).toUpperCase() + ': 盘' : '磁盘'}】`,
      `共 ${all.length} 项，合计 ${fmtSize(sum(sized))}`,
      `放心删 ${safe.length} 项 / ${fmtSize(sum(safe))}：${safe.slice(0, 12).map(it => `${it.name}(${fmtSize(it.bytes)})`).join('、') || '无'}`,
      `看清楚再删 ${caution.length} 项 / ${fmtSize(sum(caution))}：${caution.slice(0, 12).map(it => `${it.name}(${fmtSize(it.bytes)})`).join('、') || '无'}`,
      `别直接删 ${keep.length} 项：${keep.slice(0, 12).map(it => it.name).join('、') || '无'}`,
      `占空间前 8 项：${sized.slice(0, 8).map(it => `${it.name}(${fmtSize(it.bytes)}，${RISK_LABEL[it.risk] || ''})`).join('、')}`,
      '',
      '请用 3~6 句简短段落回答，不要用 Markdown 表格。',
    ];
    if (localAnswer) {
      lines.push('', '【本地规则引擎的初判（事实基准）】', String(localAnswer), '',
        '【协同要求】', '1. 初判中的数字、风险分级、能不能直接删是硬结论，不得改动；',
        '2. 在结论框架内补充原因、影响、操作细节；不要逐字复述初判，控制在 6 句以内。');
    }
    return lines.join('\n');
  }

  // 把轻量标记转成 HTML：**加粗** + 换行
  const escHtml = s => String(s).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  function render(text) {
    return escHtml(text).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/\n/g, '<br>');
  }

  return { answer, answerGlobal, detect, gDetect, render, quick: QUICK, quickGlobal: QUICK_GLOBAL, context, contextGlobal, fmtSize };
});
