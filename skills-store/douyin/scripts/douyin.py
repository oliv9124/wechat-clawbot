#!/usr/bin/env python3
"""抖音（官方技能 douyin）：下载无水印原画视频（优先走移动端分享页 SSR 秒级直拉，失败再回退无头浏览器），默认接着转出逐字稿和要点。
用法：douyin.py <抖音链接或分享文本> [--output-dir <机器人目录>/data/downloads] [--no-transcribe]
凭证（可选）：这个机器人自己的 data/skills/douyin/cookie.txt（用户在微信里发「设置凭证 抖音 <cookie>」）。没有也能下大部分视频。
输出 JSON：{success, platform, aweme_id, desc, author, statistics, create_time, cover_url, video_path, size_mb, text, summary, segments, duration_sec, process_time_sec}
"""
import argparse
import asyncio
from datetime import datetime, timezone, timedelta
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve()
sys.path.insert(0, str(HERE.parents[2] / '_shared'))
sys.path.insert(0, str(HERE.parents[2] / 'transcribe' / 'scripts'))
from clawbot_skill import cookie_dict, credential, downloads_dir  # noqa: E402

PC_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36'
MOBILE_UA = (
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) '
    'AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'
)
BJ_TZ = timezone(timedelta(hours=8))


def extract_url(text):
    m = re.search(r'https?://[^\s<>\[\]【】()（）"\x27]+', text or '')
    return m.group(0).rstrip('.,;，。；！!？?') if m else (text or '').strip()


def parse_video_id_from_url(url):
    m = (
        re.search(r'(?:video|note|slides)/(\d+)', url or '')
        or re.search(r'modal_id=(\d+)', url or '')
        or re.search(r'^\s*(\d{15,22})\s*$', url or '')
    )
    return m.group(1) if m else None


def _parse_router_data_item(html):
    m = re.search(r'window\._ROUTER_DATA\s*=\s*(\{.*?\})\s*;?\s*</script>', html or '', re.S)
    if not m:
        return {}
    try:
        data = json.loads(m.group(1))
    except Exception:
        return {}
    loader = data.get('loaderData') or {}
    for val in loader.values():
        if not isinstance(val, dict):
            continue
        for res_key in ('videoInfoRes', 'noteInfoRes'):
            res = val.get(res_key)
            if isinstance(res, dict):
                items = res.get('item_list') or []
                if items and isinstance(items[0], dict):
                    return items[0]
    return {}


def fetch_via_iesdouyin(text):
    """优先通过移动端分享页 iesdouyin.com SSR 数据获取详情（免 Cookie、免启动无头浏览器，规避 PC 网页 403）。"""
    raw_url = extract_url(text)
    video_id = parse_video_id_from_url(raw_url)
    html = ''

    if raw_url.startswith('http') and ('v.douyin.com' in raw_url or 'iesdouyin.com' in raw_url):
        try:
            req = urllib.request.Request(raw_url, headers={'User-Agent': MOBILE_UA})
            with urllib.request.urlopen(req, timeout=15) as resp:
                final_url = resp.geturl()
                video_id = parse_video_id_from_url(final_url) or video_id
                if 'iesdouyin.com' in final_url:
                    html = resp.read().decode('utf-8', 'ignore')
        except urllib.error.HTTPError as e:
            loc = e.headers.get('Location', '')
            video_id = parse_video_id_from_url(loc) or video_id
        except Exception as e:
            sys.stderr.write(f'[提示] 短链解析异常: {e}\n')

    if html:
        item = _parse_router_data_item(html)
        if item:
            return video_id or str(item.get('aweme_id') or ''), item

    if not video_id and raw_url.startswith('http'):
        try:
            req = urllib.request.Request(raw_url, headers={'User-Agent': MOBILE_UA})
            with urllib.request.urlopen(req, timeout=12) as resp:
                video_id = parse_video_id_from_url(resp.geturl())
        except urllib.error.HTTPError as e:
            video_id = parse_video_id_from_url(e.headers.get('Location', ''))
        except Exception:
            pass

    if video_id:
        for share_kind in ('video', 'slides'):
            share_url = f'https://www.iesdouyin.com/share/{share_kind}/{video_id}/'
            try:
                req = urllib.request.Request(share_url, headers={'User-Agent': MOBILE_UA})
                with urllib.request.urlopen(req, timeout=15) as resp:
                    item = _parse_router_data_item(resp.read().decode('utf-8', 'ignore'))
                    if item:
                        return video_id, item
            except Exception:
                continue

    return video_id, {}


async def _fetch_detail_once(video_id, cookies):
    """单次用无头 Chromium 打开 PC 视频页，截下页面自己请求的视频详情。"""
    from playwright.async_api import async_playwright
    event = asyncio.Event()
    detail = {}
    last_http_err = None
    async with async_playwright() as p:
        browser = await p.chromium.launch(headless=True)
        context = await browser.new_context(user_agent=PC_UA, viewport={'width': 1280, 'height': 800})
        if cookies:
            await context.add_cookies([{'name': k, 'value': v, 'domain': '.douyin.com', 'path': '/'} for k, v in cookies.items()])
        page = await context.new_page()

        async def on_response(response):
            nonlocal last_http_err
            if '/aweme/v1/web/aweme/detail/' not in response.url:
                return
            if response.status == 200:
                try:
                    data = await response.json()
                    if (data or {}).get('aweme_detail'):
                        detail['data'] = data
                        event.set()
                except Exception:
                    pass
            else:
                last_http_err = f'HTTP {response.status}'

        page.on('response', on_response)
        try:
            await page.goto(f'https://www.douyin.com/video/{video_id}?previous_page=web_code_link', wait_until='commit', timeout=25000)
            elapsed = 0.0
            while elapsed < 30.0 and not event.is_set():
                step = 1.0
                try:
                    await asyncio.wait_for(event.wait(), timeout=step)
                    break
                except asyncio.TimeoutError:
                    elapsed += step
                    if last_http_err and elapsed >= 6.0:
                        sys.stderr.write(f'[提示] PC 详情接口返回 {last_http_err}，提前结束本轮\n')
                        break
            if not event.is_set() and not last_http_err:
                sys.stderr.write('[提示] 等待 PC 视频详情超时 (30s)\n')
        except Exception as e:
            msg = str(e).strip() or type(e).__name__
            sys.stderr.write(f'[提示] 等待 PC 视频详情: {msg}\n')
        finally:
            await browser.close()
    return ((detail.get('data') or {}).get('aweme_detail') or {}), last_http_err


async def fetch_detail_pc(video_id, cookies):
    """PC 无头浏览器兜底：若携带旧 Cookie 遭遇 403，第 2 次自动改用无 Cookie 访客态重试一次。"""
    plans = [cookies, {}] if cookies else [{}, {}]
    for attempt, ck in enumerate(plans, 1):
        aweme, last_err = await _fetch_detail_once(video_id, ck)
        if aweme:
            return aweme
        if attempt < len(plans):
            mode_note = '切换无 Cookie 访客态' if (cookies and not ck) else ''
            sys.stderr.write(f'[提示] PC 第 {attempt}/{len(plans)} 次未拿到详情（{last_err or "超时"}），2s 后{mode_note}重试...\n')
            await asyncio.sleep(2.0)
    return {}


def _extract_cover_url(aweme):
    video = aweme.get('video') or {}
    for key in ('origin_cover', 'cover', 'dynamic_cover'):
        u_list = (video.get(key) or {}).get('url_list') or []
        if u_list and isinstance(u_list[0], str):
            return u_list[0]
    images = aweme.get('images') or []
    if images and isinstance(images[0], dict):
        u_list = images[0].get('url_list') or []
        if u_list and isinstance(u_list[0], str):
            return u_list[0]
    return ''


def _extract_meta(aweme, fallback_id):
    author = aweme.get('author') or {}
    stats = aweme.get('statistics') or {}
    ct = aweme.get('create_time')
    ct_str = ''
    if isinstance(ct, (int, float)) and ct > 0:
        ct_str = datetime.fromtimestamp(ct, BJ_TZ).strftime('%Y-%m-%d %H:%M:%S')
    return {
        'aweme_id': str(aweme.get('aweme_id') or fallback_id or ''),
        'desc': aweme.get('desc') or '',
        'create_time': ct_str,
        'cover_url': _extract_cover_url(aweme),
        'author': {
            'nickname': author.get('nickname') or '',
            'unique_id': author.get('unique_id') or author.get('short_id') or '',
            'sec_uid': author.get('sec_uid') or '',
        },
        'statistics': {
            'digg_count': stats.get('digg_count', 0),
            'comment_count': stats.get('comment_count', 0),
            'collect_count': stats.get('collect_count', 0),
            'share_count': stats.get('share_count', 0),
        },
    }


def _candidate_video_urls(video_obj):
    raw_urls = (
        ((video_obj.get('play_addr') or {}).get('url_list') or [])
        + ((video_obj.get('play_addr_h264') or {}).get('url_list') or [])
    )
    candidates = []
    seen = set()
    for u in raw_urls:
        if not isinstance(u, str) or not u.startswith('http'):
            continue
        no_wm = u.replace('/playwm/', '/play/').replace('playwm', 'play') if 'playwm' in u else u
        for cand in (no_wm, u):
            if cand not in seen:
                seen.add(cand)
                candidates.append(cand)
    uri = (video_obj.get('play_addr') or {}).get('uri')
    if isinstance(uri, str) and uri and not uri.startswith('http'):
        fb = f'https://aweme.snssdk.com/aweme/v1/play/?video_id={uri}&ratio=1080p&line=0'
        if fb not in seen:
            candidates.append(fb)
    return candidates


def _is_non_media_payload(content_type, head_bytes):
    ct = (content_type or '').split(';', 1)[0].strip().lower()
    if ct in ('text/html', 'application/xhtml+xml', 'application/json', 'text/plain'):
        return f'非媒体响应头 ({ct})'
    prefix = (head_bytes or b'')[:256].lstrip().lower()
    if prefix.startswith((b'<!doctype', b'<html', b'<head', b'<body', b'<script', b'{"error"', b'{"status_code"')):
        return '响应体为 HTML/风控页面而非媒体流'
    return None


def _download_stream(urls, out_path, ua, referer):
    last_err = None
    for u in urls:
        tmp_path = out_path + '.part'
        try:
            req = urllib.request.Request(u, headers={'User-Agent': ua, 'Referer': referer})
            with urllib.request.urlopen(req, timeout=60) as resp, open(tmp_path, 'wb') as f:
                ct = resp.headers.get('Content-Type', '') if getattr(resp, 'headers', None) else ''
                total = 0
                checked_head = False
                bad_reason = None
                while True:
                    chunk = resp.read(1 << 20)
                    if not chunk:
                        break
                    if not checked_head:
                        checked_head = True
                        bad_reason = _is_non_media_payload(ct, chunk)
                        if bad_reason:
                            break
                    f.write(chunk)
                    total += len(chunk)
                if bad_reason:
                    last_err = bad_reason
                    continue
            if total > 1024:
                os.replace(tmp_path, out_path)
                return True, None
            last_err = f'响应体积过小 ({total}B)'
        except Exception as e:
            last_err = str(e)
        finally:
            if os.path.exists(tmp_path):
                try:
                    os.remove(tmp_path)
                except OSError:
                    pass
    return False, last_err


def download(text, output_dir=None):
    video_id, aweme = fetch_via_iesdouyin(text)
    route = 'iesdouyin_ssr'

    if not aweme and video_id:
        sys.stderr.write('[提示] 移动端分享页未取到详情，回退无头浏览器抓取...\n')
        aweme = asyncio.run(fetch_detail_pc(video_id, cookie_dict(credential('douyin'))))
        route = 'playwright_web'

    if not video_id and not aweme:
        return {'success': False, 'error': '没能从链接里认出抖音作品 ID'}
    if not aweme:
        hint = '' if credential('douyin') else '（未配置抖音凭证，可在微信发「设置凭证 抖音 <cookie>」后再试）'
        return {'success': False, 'aweme_id': str(video_id or ''), 'error': f'没拿到视频详情{hint}'}

    meta = _extract_meta(aweme, video_id)
    out_dir = downloads_dir('douyin', output_dir)
    safe = re.sub(r'[\\/*?:"<>|#()\'`\[\] \r\n\t]+', '_', meta['desc'] or meta['aweme_id'])[:50].strip('_') or meta['aweme_id']

    images = aweme.get('images') or []
    if images and isinstance(images, list):
        img_paths = []
        for idx, img in enumerate(images[:20], 1):
            u_list = (img.get('url_list') if isinstance(img, dict) else None) or []
            if not u_list:
                continue
            img_out = os.path.join(out_dir, f"{meta['aweme_id']}_{safe}_p{idx:02d}.jpg")
            ok, _ = _download_stream(u_list, img_out, MOBILE_UA, 'https://www.iesdouyin.com/')
            if ok:
                img_paths.append(img_out)
        return {
            'success': bool(img_paths),
            'is_images': True,
            'image_count': len(images),
            'image_paths': img_paths,
            'source_route': route,
            **meta,
            **(
                {}
                if img_paths
                else {'error': '识别为抖音图文作品，但图片下载失败'}
            ),
        }

    video = aweme.get('video') or {}
    urls = _candidate_video_urls(video)
    if not urls:
        return {'success': False, 'source_route': route, **meta, 'error': '没找到视频直链'}

    out = os.path.join(out_dir, f"{meta['aweme_id']}_{safe}.mp4")
    ua = MOBILE_UA if route == 'iesdouyin_ssr' else PC_UA
    ref = 'https://www.iesdouyin.com/' if route == 'iesdouyin_ssr' else 'https://www.douyin.com/'
    ok, dl_err = _download_stream(urls, out, ua, ref)

    if not ok and route == 'iesdouyin_ssr' and video_id:
        sys.stderr.write(f'[提示] 移动端视频直链下载失败 ({dl_err})，尝试 PC 兜底...\n')
        aweme_pc = asyncio.run(fetch_detail_pc(video_id, cookie_dict(credential('douyin'))))
        if aweme_pc:
            urls_pc = _candidate_video_urls(aweme_pc.get('video') or {})
            ok, dl_err = _download_stream(urls_pc, out, PC_UA, 'https://www.douyin.com/')
            if ok:
                route = 'playwright_web'

    if not ok:
        return {'success': False, 'source_route': route, **meta, 'error': f'视频流下载失败: {dl_err}'}

    return {
        'success': True,
        'is_images': False,
        'source_route': route,
        **meta,
        'video_path': out,
        'size_mb': round(os.path.getsize(out) / 1048576, 2),
    }


def main():
    ap = argparse.ArgumentParser(description='抖音：下载无水印视频，默认转出逐字稿和要点')
    ap.add_argument('input', help='抖音链接或分享文本')
    ap.add_argument('--output-dir', help='下载到哪里（默认这个机器人的 data/downloads/douyin/）')
    ap.add_argument('--no-transcribe', action='store_true', help='只下载，不转文字')
    args = ap.parse_args()
    t0 = time.time()
    try:
        res = download(args.input, args.output_dir)
    except Exception as e:
        res = {'success': False, 'error': f'下载出错: {e}'}
    res['platform'] = 'douyin'
    if res.get('success') and not res.get('is_images') and res.get('video_path') and not args.no_transcribe:
        from transcribe import transcribe_media
        tr = transcribe_media(res['video_path'])
        if tr.get('success'):
            res.update({k: tr[k] for k in ('text', 'summary', 'segments', 'duration_sec', 'waited_sec')})
        else:
            res['transcribe_error'] = tr.get('error')
    res['process_time_sec'] = round(time.time() - t0, 2)
    print(json.dumps(res, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
