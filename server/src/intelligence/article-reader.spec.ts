import { extractReadableText, isPublicIp, readArticles, readSingleArticle, shouldFetchArticle } from './article-reader';
import type { Hit } from './research';

describe('article-reader 安全抓取与正文提取', () => {
  test('isPublicIp 拦截私网/回环/保留 IPv4 与 IPv6 地址', () => {
    expect(isPublicIp('8.8.8.8')).toBe(true);
    expect(isPublicIp('1.1.1.1')).toBe(true);
    expect(isPublicIp('2606:4700:4700::1111')).toBe(true);

    for (const blocked of [
      '0.0.0.0',
      '10.0.0.1',
      '100.64.0.1',
      '127.0.0.1',
      '169.254.169.254',
      '172.16.0.1',
      '172.31.255.255',
      '192.0.0.1',
      '192.168.1.1',
      '198.18.0.1',
      '224.0.0.1',
      '240.0.0.1',
      '::',
      '::1',
      'fc00::1',
      'fd12::1',
      'fe80::1',
      'ff02::1',
      '2001:db8::1',
      '::ffff:127.0.0.1',
      '::ffff:10.0.0.1',
      '::ffff:7f00:1',
      'not-an-ip',
    ]) {
      expect(isPublicIp(blocked)).toBe(false);
    }
    expect(isPublicIp('::ffff:8.8.8.8')).toBe(true);
  });

  test('SSRF 防护：拦截内网域名、私有 DNS、重定向到内网及超跳数', async () => {
    const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
    const fetchMock = jest.fn();

    await expect(readSingleArticle('http://localhost/admin', { lookupFn: publicLookup, fetchFn: fetchMock })).rejects.toThrow();
    await expect(readSingleArticle('http://db.internal/secret', { lookupFn: publicLookup, fetchFn: fetchMock })).rejects.toThrow();
    await expect(readSingleArticle('http://127.0.0.1:8080/health', { lookupFn: publicLookup, fetchFn: fetchMock })).rejects.toThrow();
    await expect(readSingleArticle('ftp://example.com/a', { lookupFn: publicLookup, fetchFn: fetchMock })).rejects.toThrow();

    await expect(
      readSingleArticle('https://evil.example.com/', {
        lookupFn: async () => [{ address: '169.254.169.254', family: 4 }],
        fetchFn: fetchMock,
      }),
    ).rejects.toThrow('非公网 IP');

    // 重定向跳向内网 IP 时拦截
    fetchMock.mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { location: 'http://10.0.0.5/internal' } }),
    );
    await expect(
      readSingleArticle('https://news.example.com/r', { lookupFn: publicLookup, fetchFn: fetchMock }),
    ).rejects.toThrow('非公网 IP');

    // 超过最大重定向次数返回 null
    fetchMock.mockImplementation(async () => new Response(null, { status: 302, headers: { location: 'https://news.example.com/next' } }));
    const tooMany = await readSingleArticle('https://news.example.com/start', {
      lookupFn: publicLookup,
      fetchFn: fetchMock,
    });
    expect(tooMany).toBeNull();
  });

  test('extractReadableText 优先提取 article 并清洗脚本、导航与实体', () => {
    const html = `
      <html>
        <head><style>.x{}</style><script>alert(1)</script></head>
        <body>
          <nav>首页 导航栏 菜单</nav>
          <article>
            <h1>AI 医疗影像新进展</h1>
            <p>多家三甲医院本月上线了基于多模态大模型的辅助阅片系统，大幅降低了初筛漏诊率 &amp; 医生阅片耗时。</p>
            <p>业内专家指出，数据隐私合规与临床责任界定仍是规模化推广的关键门槛&#39;核心挑战&#39;。</p>
          </article>
          <footer>版权所有</footer>
        </body>
      </html>
    `;
    const text = extractReadableText(html, 'https://example.com/article');
    expect(text).toContain('AI 医疗影像新进展');
    expect(text).toContain('& 医生阅片耗时');
    expect(text).toContain("'核心挑战'");
    expect(text).not.toContain('alert(1)');
    expect(text).not.toContain('导航栏');
    expect(text).not.toContain('版权所有');

    // Google News 壳页和过短页面返回空字符串
    expect(extractReadableText('<p>很短</p>', 'https://example.com/short')).toBe('');
    expect(
      extractReadableText(
        '<article><p>' + '足够长的一段话'.repeat(20) + '</p></article>',
        'https://news.google.com/rss/articles/abc',
      ),
    ).toBe('');
  });

  test('readArticles 并发读取、跳过非 HTML 与 Bluesky、截断正文并上报进度', async () => {
    const hits: Hit[] = [
      { title: 'Bluesky post', url: 'https://bsky.app/profile/u/post/1', date: '2026-12-10', platform: 'Bluesky', author: 'u' },
      { title: 'PDF', url: 'https://example.com/report.pdf', date: '2026-12-10', platform: 'Google 新闻', author: 'a' },
      { title: 'Valid HTML', url: 'https://example.com/ok', date: '2026-12-10', platform: 'Google 新闻', author: 'b' },
      { title: 'Plain Text', url: 'https://example.com/ok.txt', date: '2026-12-10', platform: 'Hacker News', author: 'c' },
    ];

    const longBody = '医疗大模型辅助诊断临床验证持续推进，覆盖肺结节筛查与病理分析。'.repeat(60);
    const progressCalls: Array<[number, number]> = [];

    const map = await readArticles(hits, {
      maxArticles: 5,
      concurrency: 2,
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchFn: async (url) => {
        const s = String(url);
        if (s.endsWith('.pdf')) {
          return new Response('binary', { status: 200, headers: { 'content-type': 'application/pdf' } });
        }
        if (s.endsWith('.txt')) {
          return new Response('纯文本研究简报：' + '端侧推理延迟下降明显。'.repeat(15), {
            status: 200,
            headers: { 'content-type': 'text/plain; charset=utf-8' },
          });
        }
        return new Response(`<main><p>${longBody}</p></main>`, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      },
      onProgress: (done, total) => progressCalls.push([done, total]),
    });

    expect(map.has('https://bsky.app/profile/u/post/1')).toBe(false);
    expect(map.has('https://example.com/report.pdf')).toBe(false);
    expect(map.get('https://example.com/ok')?.fullText.length).toBeLessThanOrEqual(1800);
    expect(map.get('https://example.com/ok')?.excerpt.length).toBeLessThanOrEqual(260);
    expect(map.get('https://example.com/ok.txt')?.fullText).toContain('纯文本研究简报');
    expect(progressCalls).toHaveLength(3);
    expect(progressCalls[2][1]).toBe(3);
  });

  test('编码兼容（GBK header / meta charset=gb2312 / 未知编码回退）与 Accept-Language 请求头', async () => {
    const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
    // GBK 编码 "中文新闻" + 足够长内容 (>=80 字)
    const gbkWord = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xd0, 0xc2, 0xce, 0xc5]); // 中文新闻
    const gbkBody = Buffer.concat([
      Buffer.from('<html><body><article><p>'),
      ...Array.from({ length: 35 }, () => gbkWord),
      Buffer.from('</p></article></body></html>'),
    ]);

    let seenAcceptLang = '';
    const gbkRes = await readSingleArticle('https://example.com/gbk', {
      lookupFn: publicLookup,
      fetchFn: async (_url, init) => {
        seenAcceptLang = new Headers(init?.headers).get('accept-language') || '';
        return new Response(gbkBody, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=gbk' },
        });
      },
    });
    expect(seenAcceptLang).toBe('zh-CN,zh;q=0.9,en;q=0.8');
    expect(gbkRes?.fullText).toContain('中文新闻');

    // 无 header charset，依靠 HTML 前 2KB <meta charset="gb2312"> 识别
    const metaGbkBody = Buffer.concat([
      Buffer.from('<html><head><meta http-equiv="Content-Type" content="text/html; charset=gb2312"></head><body><main><p>'),
      ...Array.from({ length: 35 }, () => gbkWord),
      Buffer.from('</p></main></body></html>'),
    ]);
    const metaRes = await readSingleArticle('https://example.com/meta-gb2312', {
      lookupFn: publicLookup,
      fetchFn: async () => new Response(metaGbkBody, { status: 200, headers: { 'content-type': 'text/html' } }),
    });
    expect(metaRes?.fullText).toContain('中文新闻');

    // 未知编码时安全回退 UTF-8
    const utf8Fallback = await readSingleArticle('https://example.com/bad-charset', {
      lookupFn: publicLookup,
      fetchFn: async () =>
        new Response('<html><body><article><p>' + 'UTF8正文内容展示测试。'.repeat(10) + '</p></article></body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html; charset=x-unknown-fake' },
        }),
    });
    expect(utf8Fallback?.fullText).toContain('UTF8正文内容展示测试');
  });

  test('extractReadableText 支持 role="main" 与 meta description 兜底', () => {
    const roleMainHtml = `
      <html><body>
        <div role="main"><div class="inner"><p>${'具身智能机器人在工厂装配线完成连续测试。'.repeat(8)}</p></div></div>
      </body></html>
    `;
    expect(extractReadableText(roleMainHtml, 'https://example.com/role-main')).toContain('具身智能机器人');

    const metaFallbackHtml = `
      <html>
        <head>
          <meta name="description" content="${'这是一段来自页面摘要的完整报道说明，包含足够多的信息量用于研究参考。'.repeat(3)}">
        </head>
        <body><div id="app">Loading...</div></body>
      </html>
    `;
    expect(extractReadableText(metaFallbackHtml, 'https://example.com/spa')).toContain('来自页面摘要的完整报道');

    const ogFallbackHtml = `
      <html>
        <head>
          <meta property="og:description" content="${'OG 描述提供了足够长度的新闻核心摘要供研究助手提取分析。'.repeat(3)}">
        </head>
        <body><script>enable javascript</script><p>Enable JavaScript</p></body>
      </html>
    `;
    expect(extractReadableText(ogFallbackHtml, 'https://example.com/og')).toContain('OG 描述提供了足够长度');

    // 不足 80 字的 meta description 仍返回空；news.google.com 仍拦截
    expect(
      extractReadableText('<html><head><meta name="description" content="太短了"></head><body></body></html>', 'https://example.com/short'),
    ).toBe('');
    expect(extractReadableText(ogFallbackHtml, 'https://news.google.com/rss/articles/abc')).toBe('');
  });

  test('shouldFetchArticle 跳过 news.google.com 与 Bluesky，readArticles 回调精确传出 succeeded', async () => {
    const hits: Hit[] = [
      { title: 'bsky', url: 'https://bsky.app/profile/u/post/1', date: '2026-12-10', platform: 'Bluesky', author: 'u' },
      { title: 'gnews shell', url: 'https://news.google.com/rss/articles/AU_yqL123', date: '2026-12-10', platform: 'Google 新闻', author: 'g' },
      { title: 'ok', url: 'https://example.com/good', date: '2026-12-10', platform: 'Bing 新闻', author: 'b' },
      { title: '404', url: 'https://example.com/missing', date: '2026-12-10', platform: 'Bing 新闻', author: 'b' },
    ];
    expect(shouldFetchArticle(hits[0])).toBe(false);
    expect(shouldFetchArticle(hits[1])).toBe(false);
    expect(shouldFetchArticle(hits[2])).toBe(true);

    const progress: Array<[number, number, number]> = [];
    const map = await readArticles(hits, {
      maxArticles: 10,
      concurrency: 1,
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchFn: async (url) => {
        if (String(url).includes('missing')) return new Response('', { status: 404 });
        return new Response(`<article><p>${'真实新闻正文段落内容。'.repeat(12)}</p></article>`, {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      },
      onProgress: (done, total, succeeded) => progress.push([done, total, succeeded]),
    });

    expect(map.size).toBe(1);
    expect(progress).toEqual([
      [1, 2, 1],
      [2, 2, 1],
    ]);
  });

  test('大体积响应在 512KB 处安全截断，role="main" 支持自闭合标签与实体解码', async () => {
    const roleHtml = `<html><body><div role="main"><img src="x"/><p>正文&#38;&#x26;测试：${'前沿智能计算平台加速研发迭代。'.repeat(8)}</p></div></body></html>`;
    expect(extractReadableText(roleHtml, 'https://example.com/r2')).toContain('正文&&测试');

    const chunk = Buffer.from(`<article><p>${'A'.repeat(200_000)}</p></article>`);
    const hugeBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(chunk);
        controller.enqueue(chunk);
        controller.enqueue(chunk);
        controller.close();
      },
    });
    const res = await readSingleArticle('https://example.com/huge', {
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchFn: async () => new Response(hugeBody, { status: 200, headers: { 'content-type': 'text/html' } }),
    });
    expect(res?.fullText.length).toBe(1800);
  });
});
