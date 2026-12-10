"""Run the bundled reader against synthetic, in-memory Mac and Android responses.

npm run build:reader; python3 scripts/smoke-reader.py [--chrome PATH] [--shots DIR]
Requires Playwright and Chromium for development only. All page requests are intercepted.
"""
import argparse
from base64 import b64decode
from pathlib import Path
from urllib.parse import urlsplit
from playwright.sync_api import sync_playwright, expect

build = Path(__file__).resolve().parents[1] / 'build' / 'reader'
titles = [
    ('Reading Between the Lines: Recovering Paragraphs from Scientific PDFs', '从科学论文 PDF 中恢复连续段落'),
    ('Finding Similar Figures in Scientific Articles', '科学论文中的相似图检索'),
    ('A Field Guide to Small Language Models', '小型语言模型的实验指南'),
    ('When Do Readers Return to a Paper?', '读者何时重新打开一篇论文？'),
]
papers = [dict(id=f'{i + 1:032x}', title=titles[i % 4][0] + (f' · {i + 1}' if i >= 4 else ''),
               translatedTitle=titles[i % 4][1], author=['Ada Lin', 'Rui Li', 'Chen Yu'][i % 3],
               folders=['研究/排版' if i % 2 == 0 else '研究/检索'], tags=['笔记', '方法' if i % 2 == 0 else '文献'],
               favorite=i % 2 == 0, readingStatus=['reading', 'unread', 'done'][i % 3]) for i in range(128)]
blocks = []
long_math = '+'.join(r'\frac{a_i}{1+b_i}' for _ in range(18)) + '=W'
english = 'An analysis tests characterization carefully. The inline value $x^2$ stays in the sentence. A wide expression $' + long_math + '$ follows.'
for number, heading, zh in [(1, 'Introduction', '引言'), (3, 'Methods', '方法'), (6, 'Results', '结果')]:
    for i in range(10):
        en = heading if i == 0 else english if number == 1 and i == 1 else 'A paragraph is easier to follow when its sentences stay together. We compared the same passage across three different reading layouts.'
        target = zh if i == 0 else '句子连在一起时，段落的意思更容易理解。我们用同一段文字比较了三种不同的阅读排版。'
        blocks.append(dict(id=f'p{number}-b{i + 1}', page=number, label='paragraph_title' if i == 0 else 'text', text=en,
                           translation=dict(status='complete', sentences=[dict(source=en, target=target)])))
figure_bounds = dict(x=.06, y=.23, width=.87, height=.2)
blocks.insert(1, dict(id='p1-b11', page=1, label='image', image=True, bounds=figure_bounds))
matrix = r'\begin{bmatrix}x & \begin{pmatrix}a\\b\end{pmatrix}\\y & z\end{bmatrix}'
for equation in range(2, 5):
    math = '$$\n' + matrix + '+' + long_math + fr'\tag*{{({equation})}}' + '\n$$'
    blocks.insert(equation, dict(id=f'p1-b{10 + equation}', page=1, label='display_formula',
                                 translation=dict(status='complete', formulaMarkdown=math)))
figure = b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPwatkAAAKaAX/rjVzbAAAAAElFTkSuQmCC')
revision, replacement_revision = 'a' * 64, 'b' * 64
replacement = dict(id='f' * 32, title='A paper in the replacement library')
library = {'papers': papers, 'categories': ['待整理', '研究/排版', '研究/检索'], 'includeChildren': True}
reading = dict(blocks=blocks, layoutPdfVersion='current', layoutPdfSha256='d' * 64, note='Offline paper note <script>not code</script>',
               annotations=[dict(kind='highlight', page=3, text='A saved annotation', note='A saved comment')])

port = """window.calls = []; window.companion = { postMessage(raw) {
  const m = JSON.parse(raw); window.calls.push(m);
  const send = reply => this.onmessage({data: JSON.stringify(reply)});
  window.nativeResponse(m).then(replies => replies.forEach(send));
} };"""


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--chrome'); parser.add_argument('--shots', type=Path); args = parser.parse_args()
    if args.shots:
        args.shots.mkdir(exist_ok=True, parents=True)
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=args.chrome, headless=True)
        context = browser.new_context(viewport={'width': 360, 'height': 780}, locale='zh-CN', service_workers='block')
        errors = []
        mac_gets, figure_gets = [], []
        phone = dict(paired=False, snapshot=None, online=False, scope=False, sync_mode='initial', interrupted=None)

        def native_response(_source, m):
            def answer(body=None, status=200):
                return [dict(id=m['id'], status=status, body=body or {})]
            op = m['op']
            if op == 'scan':
                assert phone['online']
                phone.update(paired=True, snapshot=None)
            if op in ('scan', 'state'):
                return answer(dict(paired=phone['paired'], embedded=phone['paired']))
            if op == 'theme':
                return answer()
            if op == 'openFigure':
                assert m['revision'] == phone['snapshot'] and m['paper'] in ids and m['page'] == 1, m
                assert m['bounds'] == figure_bounds and m['layoutPdfSha256'] == 'd' * 64, m
                if phone.get('unavailable_figure'):
                    return answer({'error': '无法从当前版本定位或读取高清图表。'}, 409)
                return answer()
            if op == 'sync':
                assert phone['online']
                if not phone['scope']:
                    return answer({'error': '请重新扫描允许离线下载的二维码。'}, 403)
                if phone['sync_mode'] == 'interrupt':
                    phone['interrupted'] = m['id']
                    return [dict(id=m['id'], progress=dict(done=1024, bytes=99999, files=1, total=3))]
                if phone['sync_mode'] == 'replace':
                    if not m.get('confirmation'):
                        return answer({'replace': 'confirm-this-library'})
                    assert m['confirmation'] == 'confirm-this-library'
                    phone['snapshot'] = replacement_revision
                    return answer(dict(added=1, changed=0, removed=0, settingsChanged=False))
                phone['snapshot'] = revision
                return answer(dict(added=len(papers), changed=0, removed=0, settingsChanged=True))
            if op == 'cancelSync':
                stopped, phone['interrupted'] = phone['interrupted'], None
                return answer(dict(cancelled=True)) + [dict(id=stopped, status=499, body={'error': '已取消同步，原离线书库未改变。'})]
            if op == 'forget':
                phone.update(paired=False, snapshot=None)
                return answer()
            if op in ('onlinePaper', 'checkUpdate', 'post'):
                assert phone['online'], m
                if op == 'checkUpdate':
                    return answer(dict(state='online', installed='0.9.0'))
                if op == 'post':
                    assert m['path'].endswith('/processing'), m
                    return answer(dict(status='complete', translationsDone=30, translationsTotal=30))
                return answer()
            raise AssertionError(f'unexpected native operation: {m}')

        def serve(route):
            uri = urlsplit(route.request.url); path = uri.path
            if uri.hostname == 'reader.test' and route.request.method == 'GET':
                if path == '/offline/library':
                    if phone['snapshot'] == revision:
                        return route.fulfill(json=dict(library, revision=revision))
                    if phone['snapshot'] == replacement_revision:
                        return route.fulfill(json=dict(papers=[replacement], categories=[], includeChildren=True, revision=replacement_revision))
                    return route.fulfill(status=404, json={'error': '没有下载'})
                if path.startswith(f'/offline/{revision}/papers/') and phone['snapshot'] == revision:
                    paper, _, media = path.removeprefix(f'/offline/{revision}/papers/').partition('/')
                    if paper in ids and not media:
                        return route.fulfill(json=phone.get('reading', reading))
                    if paper in ids and media == 'images/p1-b11':
                        figure_gets.append(path)
                        return route.fulfill(body=figure, content_type='image/png')
                if path.startswith('/v1/'):
                    mac_gets.append(path)
                    if not phone['online']:
                        errors.append(f'unexpected online request while offline: {path}')
                        return route.fulfill(status=503, json={'error': 'Mac 不在线'})
                    if path == '/v1/library':
                        return route.fulfill(json=library)
                    paper, _, resource = path.removeprefix('/v1/papers/').partition('/')
                    if paper in ids:
                        if not resource:
                            return route.fulfill(json={'blocks': blocks})
                        if resource == 'edition':
                            return route.fulfill(json={'blocks': blocks, 'originalChanged': True})
                        if resource == 'images/p1-b11':
                            return route.fulfill(body=figure, content_type='image/png')
                    if path.endswith('/assistant'):
                        return route.fulfill(json={'messages': [], 'run': None})
                if path in ['/index.html', '/reader.js', '/reader.css', '/katex.css'] or (path.startswith('/fonts/') and Path(path).name in font_names):
                    return route.fulfill(path=build / path.lstrip('/'))
            errors.append(f'unexpected request: {route.request.method} {uri.hostname}{path}'); route.abort()

        ids = {p['id'] for p in papers}; font_names = {p.name for p in (build / 'fonts').iterdir()}
        context.route('**/*', serve); context.expose_binding('nativeResponse', native_response); context.add_init_script(port)
        page = context.new_page(); page.on('pageerror', lambda e: errors.append(str(e)))
        page.goto('https://reader.test/index.html')
        buttons = lambda name: page.get_by_role('button', name=name, exact=True)
        count, cards, search = page.locator('.count'), page.locator('.paper-card'), page.get_by_role('searchbox')
        def shot(name):
            if args.shots:
                page.screenshot(path=args.shots / (name + '.png'))
        def fits():
            assert page.evaluate('document.documentElement.scrollWidth <= innerWidth'), 'horizontal overflow'
        def manage():
            if count.is_visible():
                buttons('打开论文分类').click()
            buttons('管理 Mac 连接').click()
        def ops():
            return page.evaluate("window.calls.map(m => m.op)")
        def action_ops():
            return [op for op in ops() if op not in {'state', 'theme'}]
        def assert_local(*actions):
            assert not mac_gets and action_ops() == list(actions), (mac_gets, ops())

        # Pairing is not permission to silently fetch, even when a Mac is present.
        phone['online'] = True
        buttons('扫描电脑二维码').click()
        expect(buttons('下载论文库')).to_be_visible()
        assert_local('scan')
        buttons('下载论文库').click(); buttons('开始下载').click()
        expect(page.get_by_text('请重新扫描允许离线下载的二维码。')).to_be_visible()
        phone['scope'] = True
        buttons('重试同步').click(); expect(page.get_by_text('同步完成：新增 128 篇', exact=False)).to_be_visible()
        buttons('完成').click(); expect(count).to_have_text('128 篇论文')
        phone['online'] = False
        page.reload()
        expect(count).to_have_text('128 篇论文'); expect(cards).to_have_count(40); fits(); shot('library')
        search.fill('Ａｄａ 方法'); expect(count).to_have_text('22 篇论文')
        buttons('星标').click(); expect(search).to_have_value('Ａｄａ 方法'); expect(count).to_have_text('22 篇论文')
        search.fill('missing question'); buttons('清除搜索').click(); expect(search).to_be_focused()
        expect(count).to_have_text('64 篇论文'); expect(cards).to_have_count(40)
        buttons('打开论文分类').click(); buttons('展开研究').click(); page.locator('.drawer-row').filter(has_text='排版').click()
        expect(page.get_by_role('heading', level=1)).to_have_text('研究 / 排版'); expect(count).to_have_text('64 篇论文')
        buttons('在读').click(); expect(count).to_have_text('43 篇论文'); buttons('星标').click(); search.fill('笔记')
        buttons('再显示 24 篇').click(); expect(cards).to_have_count(64)
        card = cards.nth(50); card.scroll_into_view_if_needed(); paper_id = card.get_attribute('data-paper')
        before = page.locator('.library-scroll').evaluate('(e) => e.scrollTop'); assert before > 1500
        card.click(); expect(page.locator('.reflow-block')).to_have_count(len(blocks)); expect(page.locator('.processing-bar')).to_be_hidden()
        expect(page.locator('.reflow-block img')).to_have_js_property('naturalWidth', 1)
        assert figure_gets
        assert_local()
        expect(buttons('在 Mac 处理')).to_have_count(0)
        buttons('放大图片').click()
        assert_local('openFigure')
        buttons('调整阅读外观').click()
        page.locator('.appearance input[type=range]').press('End')
        expect(page.get_by_text('字号 25', exact=True)).to_be_visible()
        buttons('完成').click()
        for width in (320, 360):
            page.set_viewport_size(dict(width=width, height=780))
            fits()
            for equation in range(2, 5):
                formula = page.locator(f'#p1-b{10 + equation}')
                expect(formula.locator('.formula-number')).to_have_text(f'({equation})')
                assert formula.evaluate('''e => {
                    const scroll = e.querySelector('.media-scroll');
                    const number = e.querySelector('.formula-number');
                    const last = scroll.querySelector('.katex-html > .katex-base:last-child');
                    const rail = number.getBoundingClientRect().left;
                    const edge = scroll.getBoundingClientRect().right;
                    if (edge > rail || scroll.scrollWidth <= scroll.clientWidth || last.textContent.trim() !== 'W') return false;
                    scroll.scrollLeft = scroll.scrollWidth;
                    const right = last.getBoundingClientRect().right;
                    return scroll.scrollLeft > 0 && right <= edge + 1 && right <= rail && number.getBoundingClientRect().left === rail;
                }'''), (width, equation)
            prose = page.locator('#p1-b2 .source p')
            expect(prose.locator('.media-inline.media-wide')).to_have_count(1)
            expect(prose.locator('.media-inline:not(.media-wide)')).to_have_count(1)
            assert prose.evaluate('''e => {
                const text = e.firstChild, range = document.createRange();
                for (const word of text.textContent.matchAll(/[a-z]{2,}/gi)) {
                    range.setStart(text, word.index);
                    range.setEnd(text, word.index + word[0].length);
                    if (range.getClientRects().length !== 1) return false;
                }
                return true;
            }'''), width
            shot(f'media-{width}')
        buttons('调整阅读外观').click()
        size = page.locator('.appearance input[type=range]')
        size.press('Home')
        for _ in range(3):
            size.press('ArrowRight')
        buttons('完成').click()
        expect(page.get_by_text('引言', exact=True)).to_be_visible()
        for label in ('打开原始 PDF', '打开现稿 PDF', '笔记与批注'):
            expect(buttons(label)).to_have_count(0)
        buttons('打开论文助手').click()
        assert_local('openFigure')
        buttons('收起论文助手').click()
        buttons('打开阅读导航').click(); expect(page.get_by_label('选择原文页码').locator('option')).to_have_count(3)
        expect(page.get_by_text('当前第 1 页 · 已载入 3 页正文')).to_be_visible(); fits(); shot('navigation')
        page.locator('.section-row').filter(has_text='方法').click()
        expect(page.locator('#p3-b1')).to_be_focused()
        def aligned(block_id):
            delta = page.locator('#' + block_id).evaluate("e => e.getBoundingClientRect().top - document.querySelector('.flow').getBoundingClientRect().top")
            assert 6 <= delta <= 10, (block_id, delta)
        aligned('p3-b1'); buttons('打开阅读导航').click(); expect(page.locator('.section-row[aria-current]')).to_contain_text('方法')
        page.get_by_label('选择原文页码').select_option('p6-b1'); buttons('跳转').click(); expect(page.locator('#p6-b1')).to_be_focused(); aligned('p6-b1')
        buttons('调整阅读外观').click(); page.get_by_label('背景').select_option('dark'); page.get_by_label('阅读方式').select_option('source'); buttons('完成').click()
        buttons('打开阅读导航').click(); expect(page.locator('.section-row[aria-current]')).to_contain_text('Results'); fits(); shot('navigation-dark')
        assert page.evaluate('window.neoBack()'); expect(page.locator('.reading-nav')).to_have_count(0); expect(buttons('打开阅读导航')).to_be_focused()
        assert page.evaluate('window.neoBack()'); expect(cards).to_have_count(64); expect(search).to_have_value('笔记'); expect(buttons('星标')).to_have_attribute('aria-pressed', 'true')
        expect(page.locator(f'[data-paper="{paper_id}"]')).to_be_focused(); after = page.locator('.library-scroll').evaluate('(e) => e.scrollTop')
        assert abs(before - after) <= 1, ('shelf offset', before, after)
        for width in [320, 768]:
            page.set_viewport_size({'width': width, 'height': 695}); fits(); buttons('打开论文分类').click(); expect(buttons('收起研究')).to_be_visible()
            buttons('收起论文分类').click()
        assert_local('openFigure')
        assert page.evaluate('Object.keys(localStorage)') == ['appearance']

        # Manual synchronization can be interrupted before publication.
        phone.update(online=True, sync_mode='interrupt')
        buttons('同步论文库').click(); buttons('开始同步').click()
        expect(page.get_by_role('progressbar', name='论文库下载进度')).to_be_visible()
        buttons('取消同步').click()
        expect(page.get_by_text('已取消同步，原离线书库未改变。')).to_be_visible()
        buttons('关闭').click(); expect(cards).to_have_count(64)

        # App updates, chat and processing are reachable, but only when requested.
        manage(); buttons('检查应用更新').click()
        expect(page.get_by_text('已是最新版本（0.9.0）。')).to_be_visible()
        buttons('关闭').click()
        phone['reading'] = dict(reading, blocks=[])
        cards.first.click(); expect(buttons('在 Mac 处理')).to_be_visible()
        expect(page.get_by_text('尚无重排正文', exact=True)).to_be_visible()
        assert not mac_gets and 'post' not in ops()
        buttons('打开论文助手').click()
        buttons('同步会话').click()
        expect(page.get_by_text('正在同步会话…')).to_have_count(0)
        assert len(mac_gets) == 1 and mac_gets[0].endswith('/assistant')
        buttons('收起论文助手').click()
        buttons('在 Mac 处理').click()
        expect(page.locator('.reflow-block')).to_have_count(len(blocks))
        expect(page.locator('.processing-bar')).to_be_hidden()
        assert sum(path.rsplit('/', 1)[-1] in ids for path in mac_gets) == 1 and ops().count('post') == 1
        assert page.evaluate('window.neoBack()')
        # A partial translation needs work in bilingual mode, not in original-only mode.
        pending = dict(id='p2-b1', page=2, label='text', text='Not translated yet.')
        phone['reading'] = dict(reading, blocks=[blocks[0], pending])
        cards.first.click(); expect(page.locator('.reflow-block')).to_have_count(2)
        expect(page.locator('.processing-bar')).to_be_hidden()
        buttons('调整阅读外观').click(); page.get_by_label('阅读方式').select_option('both'); buttons('完成').click()
        expect(page.get_by_text('译文已完成 1/2 段', exact=True)).to_be_visible()
        assert ops().count('post') == 1
        buttons('在 Mac 处理').click(); expect(page.locator('.processing-bar')).to_be_hidden()
        expect(page.locator('.reflow-block')).to_have_count(len(blocks)); assert ops().count('post') == 2
        assert page.evaluate('window.neoBack()')
        # An illustration without a caption needs no translation. Neither old nor unverified
        # coordinates can open a full PDF; a native crop failure must also return to the thumbnail.
        for version in ('stale', 'unknown', 'current'):
            phone['reading'] = dict(reading, blocks=[blocks[1]], layoutPdfVersion=version)
            phone['unavailable_figure'] = version == 'current'
            attempts = ops().count('openFigure')
            cards.first.click(); expect(page.locator('.reflow-block')).to_have_count(1)
            expect(page.locator('.processing-bar')).to_be_hidden()
            buttons('放大图片').click()
            expect(page.get_by_role('dialog', name='图片缩略图')).to_be_visible()
            expect(page.locator('.preview-notice')).to_contain_text('当前显示缩略图')
            assert ops().count('openFigure') == attempts + int(version == 'current')
            expect(buttons('查看整页')).to_have_count(0)
            buttons('关闭').click()
            assert page.evaluate('window.neoBack()')
        del phone['reading']
        manage(); buttons('在线查看 Mac 论文库').click()
        expect(page.get_by_text('在线书库 · 最近打开优先')).to_be_visible()
        assert mac_gets[-1] == '/v1/library'
        cards.first.click()
        expect(page.get_by_text('主 PDF 已更换，下方重排与译文为旧版。', exact=False)).to_be_visible()
        expect(buttons('在 Mac 处理')).to_have_count(0)
        assert sum(path.endswith('/edition') for path in mac_gets) == 1
        assert page.evaluate('window.neoBack()')
        buttons('返回离线论文库').click()
        expect(page.get_by_text('离线书库 · 最近打开优先')).to_be_visible()

        # A different library needs a second deliberate confirmation; decline preserves the old shelf.
        phone['sync_mode'] = 'replace'
        buttons('同步论文库').click(); buttons('开始同步').click()
        expect(buttons('替换并下载')).to_be_visible()
        buttons('关闭').click(); expect(cards).to_have_count(64)
        buttons('同步论文库').click(); buttons('开始同步').click(); buttons('替换并下载').click()
        expect(page.get_by_text('同步完成：新增 1 篇', exact=False)).to_be_visible()
        buttons('完成').click(); expect(count).to_have_text('1 篇论文')
        expect(page.get_by_text(replacement['title'], exact=True)).to_be_visible()
        phone['online'] = False
        online_requests = list(mac_gets)
        page.reload(); expect(page.get_by_text(replacement['title'], exact=True)).to_be_visible()
        assert mac_gets == online_requests and not action_ops(), (mac_gets, ops())
        manage(); buttons('移除配对并清除下载').click()
        expect(buttons('确认移除')).to_be_visible(); assert 'forget' not in ops()
        buttons('确认移除').click(); expect(buttons('扫描电脑二维码')).to_be_visible()
        page.reload(); expect(buttons('扫描电脑二维码')).to_be_visible()
        assert 'sync' not in ops() and not errors, errors
        browser.close(); print(f'PASS: offline lifecycle, explicit online work, interruption and replacement; 128-paper filters, restored offset {before}px, sparse-page jumps and 320/360/768px layouts.')

if __name__ == '__main__':
    main()
