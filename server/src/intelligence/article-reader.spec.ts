import { extractReadableText, isPublicIp, readArticles, readSingleArticle } from './article-reader';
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
});
