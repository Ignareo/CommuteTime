#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""抓取 metroman 的线路目录，生成 index.html 用的专名线路表。

建圈时只能靠「城市 + 线路名」调 AMap.LineSearch 补查编号缺口枚举不到的线路
（亦庄线、S1线、有轨电车、APM、市域线……）。metroman 的 /cities 覆盖全国 48 个
城市页（含佛山/绍兴/滁州/海宁/许昌/马鞍山/桃园等共享页），本脚本把它整理成：

    {"version":1,"source":"https://www.metroman.cn/cities","generated":"YYYY-MM-DD",
     "cities":{"北京":[{"name":"亦庄线"},...],...}}

输出是最小化 JSON（无空格、单行），改完请直接覆盖，不要手改格式。

约定：
- 只保留「非纯编号线」：`N号线` 由建圈时的编号缺口补查覆盖，不必重复列。
- `name` 是高德侧能对上的写法（站点 address / LineSearch 返回名去掉方向后缀）。
- `query` 只在 name 直接查不到时才写（成都 S3资阳线 要查「资阳线」，
  高德返回 `S3(资阳)线`；温州/台州/贵阳的 `S1线` 要查「S1」）。
- `alias` 是用户在网页输入框里可能使用的另一种叫法（metroman 名、简称）。
- 少数线路归到它实际所在的城市（佛山2/3号线、南海有轨 → 佛山；宁滁线 → 滁州）。

用法：
    python3 tools/fetch_metroman_lines.py            # 写 special-lines.json
    python3 tools/fetch_metroman_lines.py --dry-run  # 只打印统计

域名：metroman.cc 返回的证书签给 metroman.cn（域名不匹配，浏览器同样会报错），
所以脚本用证书匹配的规范域名 https://www.metroman.cn，保持默认 TLS 校验。
"""

import argparse
import datetime
import html
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request

BASE = 'https://www.metroman.cn'
UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' \
     '(KHTML, like Gecko) Chrome/126.0 Safari/537.36 CommuteTime/1.0'
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DEFAULT_OUT = os.path.join(ROOT, 'special-lines.json')

# 共享城市页里，线路实际归属的城市（页面首城是主城市）
CITY_OVERRIDES = {
    'guangzhou|南海有轨1号线': '佛山',
    'guangzhou|佛山2号线': '佛山',
    'guangzhou|佛山3号线': '佛山',
    'nanjing|宁滁线': '滁州',
    'taipei|桃园捷运机场线': '桃园',
}

# 同一页里的线路也要给共享页的副城市各挂一份（从该城市出发同样用得上）
ALSO_CITIES = {
    'guangzhou|广佛线': ['佛山'],
    'nanjing|S2号线': ['马鞍山'],
    'zhengzhou|郑许线': ['许昌'],
    'hangzhou|杭海城际': ['嘉兴'],
}

# 键为「最终城市|metroman 线路名」
LINE_OVERRIDES = {
    # 上海：市域机场线 LineSearch 只认短名「机场线」
    '上海|市域机场线': {'query': '机场线'},
    # 成都：S3 资阳线只能查「资阳线」，高德返回 S3(资阳)线；有轨蓉2号线带支线
    '成都|S3资阳线': {'query': '资阳线'},
    '成都|有轨电车蓉2号线(支线)': {
        'name': '有轨电车蓉2号线支线', 'query': '有轨电车蓉2号线支线'},
    # 广州：高德规范名都带「电车」，短名也能查到
    '广州|海珠有轨': {'name': '海珠有轨电车1号线', 'query': '海珠有轨电车1号线'},
    '广州|黄埔有轨1号线': {'name': '黄埔有轨电车1号线', 'query': '黄埔有轨1号线'},
    '广州|黄埔有轨2号线': {'name': '黄埔有轨电车2号线', 'query': '黄埔有轨2号线'},
    # 佛山：南海有轨要在 city=佛山 才查得到
    '佛山|南海有轨1号线': {'name': '南海有轨电车1号线', 'query': '南海有轨电车1号线'},
    # S1 系列：带「线」查不到，短名 S1 才能命中（返回 轨道交通S1线）
    '贵阳|S1号线': {'name': 'S1线', 'query': 'S1', 'alias': 'S1号线'},
    '温州|S1线': {'query': 'S1'},
    '台州|S1线': {'query': 'S1'},
    # 滁州：宁滁线只能按 S4号线 查（高德返回 地铁S4号线(宁滁线)）
    '滁州|宁滁线': {'name': 'S4号线', 'query': 'S4号线', 'alias': '宁滁线'},
    # 高雄/台中：高德把城市名写进线路名
    '高雄|红线': {'name': '高雄捷运红线', 'query': '高雄捷运红线', 'alias': '红线'},
    '高雄|橘线': {'name': '高雄捷运橘线', 'query': '高雄捷运橘线', 'alias': '橘线'},
    '高雄|环状轻轨': {
        'name': '高雄捷运环状轻轨', 'query': '高雄捷运环状轻轨', 'alias': '环状轻轨'},
    '台中|绿线': {'name': '台中捷运绿线', 'query': '台中捷运绿线', 'alias': '绿线'},
    # 重庆云巴：高德返回名多一个「线」字
    '重庆|重庆云巴': {'name': '重庆云巴线', 'query': '重庆云巴'},
    # 绍兴 1/2 号线是普通编号线，建圈时编号缺口补查（地铁1号线/地铁2号线）已覆盖，
    # 且 1 号线在 city=杭州 会与杭州 1 号线共用速度键，这里不重复列
    '杭州|绍兴1号线': {'skip': True},
    '杭州|绍兴2号线': {'skip': True},
}

# metroman 线路目录没收录、但高德有运营站序的线路，按城市手工补上。
# 上海松江有轨电车（1 号线 23 站、2 号线内外圈各 37 站，status=1 运营中）不在
# metroman 的上海页里；不补的话它既进不了编号缺口补查（地铁1/2号线是别条线），
# 也不会出现在站点 address 里，松江的实时圈永远用不上。
# 其余城市同理：高德把电车站归在公交站（150700），地铁圈的首轮站点检索只查
# 150500，纯地铁圈看不到这些站；只有专名表能让它在 SUBWAY 圈里也被补查。
# 线路名以「高德 LineSearch 能命中的写法」为准（苏州不带「苏州」前缀，大连/长春
# 站点地址只写线路号），逐一实测过 status=1；停运/查不到的不列（沈阳浑南 1 号线
# status=0、2/3 号线 LineSearch 无数据，佛山高明有轨 status=0，列进来只会每圈
# 白花一次查询再被过滤）。
EXTRA_LINES = [
    {'city': '上海', 'name': '松江有轨电车1号线'},
    {'city': '上海', 'name': '松江有轨电车2号线'},
    # 苏州高新区有轨电车：查询与站点地址都写「有轨电车N号线」
    {'city': '苏州', 'name': '有轨电车1号线'},
    {'city': '苏州', 'name': '有轨电车2号线主线'},
    {'city': '苏州', 'name': '有轨电车2号线支线'},
    # 大连老式有轨：站牌只写 201路/202路，LineSearch 返回 type=有轨电车
    {'city': '大连', 'name': '201路'},
    {'city': '大连', 'name': '202路'},
    # 长春：G54/G55，返回名也是 G54路/G55路
    {'city': '长春', 'name': 'G54路'},
    {'city': '长春', 'name': 'G55路'},
    {'city': '淮安', 'name': '有轨电车1号线'},
    {'city': '青岛', 'name': '有轨电车示范线'},
    {'city': '武汉', 'name': '光谷有轨电车L1路'},
    {'city': '武汉', 'name': '光谷有轨电车L2路'},
    # 沈阳浑南：仅 5 号线仍运营，1/2/3 号线 status=0
    {'city': '沈阳', 'name': '浑南现代有轨电车5号线'},
    # 香港轻铁：查「轻铁线」一次返回 751/615/614/505/610/507/615P/761P/614P/705/706
    # 共 10 条运营线（type=有轨电车），查单条「轻铁751线」也能命中
    {'city': '香港', 'name': '轻铁线'},
]

CITY_RE = re.compile(r'data-key="([^"]+)"(.{0,800}?)href="(/cities/[^"\s]+)"', re.S)
LINE_RE = re.compile(r'<a aria-label="([^"]+)"(.{0,600}?)data-key="([^"]+)"', re.S)
PLAIN_LINE_RE = re.compile(r'^(地铁|轨道交通)?\d+号线$')
SKIP_WORDS = ('在建', '规划')


def fetch(path, retries=3):
    url = path if path.startswith('http') else BASE + path
    last = None
    for i in range(retries):
        try:
            req = urllib.request.Request(url, headers={'User-Agent': UA})
            with urllib.request.urlopen(req, timeout=25) as r:
                return r.read().decode('utf-8', 'replace')
        except (urllib.error.URLError, TimeoutError, OSError) as e:
            last = e
            time.sleep(1.2 * (i + 1))
    raise SystemExit('抓取失败：%s（%s）' % (url, last))


def fetch_cities():
    """返回 [(slug, [城市名...]), ...]，保持页面顺序；共享页的副城市跟在主城市后。"""
    page = fetch('/cities')
    out, seen = [], {}
    for m in CITY_RE.finditer(page):
        fields = m.group(1).split('|')
        city = (fields[6] if len(fields) > 6 else '').strip()
        slug = m.group(3).rstrip('/').split('/')[-1]
        if not city or not slug:
            continue
        key = (slug, city)
        if key in seen:
            continue
        seen[key] = True
        for item_slug, item_cities in out:
            if item_slug == slug:
                item_cities.append(city)
                break
        else:
            out.append((slug, [city]))
    return out


def fetch_lines(slug):
    page = fetch('/cities/%s/lines' % slug)
    names, seen = [], set()
    for m in LINE_RE.finditer(page):
        name = html.unescape(m.group(1)).strip()
        if not name or name in seen:
            continue
        seen.add(name)
        names.append(name)
    return names


def is_special(name):
    if not name or name in SKIP_WORDS:
        return False
    if PLAIN_LINE_RE.match(name):
        return False
    if name.isdigit():
        return False
    return True


def expand(name):
    """metroman 把共线运营的两条线合成一行（2号线/8号线、1号线/S1号线）。"""
    return [x.strip() for x in re.split(r'[/、]', name) if x.strip()]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--output', default=DEFAULT_OUT)
    ap.add_argument('--dry-run', action='store_true')
    args = ap.parse_args()

    cities = fetch_cities()
    if not cities:
        raise SystemExit('城市页没解析出任何城市，站点结构可能变了')

    data = {}
    stats = {'pages': 0, 'names': 0, 'kept': 0, 'skipped': 0}

    for slug, names in cities:
        primary = names[0]
        stats['pages'] += 1
        lines = fetch_lines(slug)
        for raw in lines:
            for name in expand(raw):
                stats['names'] += 1
                if not is_special(name):
                    continue
                city = CITY_OVERRIDES.get('%s|%s' % (slug, name), primary)
                ov = LINE_OVERRIDES.get('%s|%s' % (city, name), {})
                if ov.get('skip'):
                    stats['skipped'] += 1
                    continue
                entry = {'name': ov.get('name', name)}
                if ov.get('query') and ov['query'] != entry['name']:
                    entry['query'] = ov['query']
                alias = ov.get('alias', name)
                if alias and alias != entry['name']:
                    entry['alias'] = alias
                targets = [city] + ALSO_CITIES.get('%s|%s' % (slug, name), [])
                for target in targets:
                    bucket = data.setdefault(target, [])
                    if any(x['name'] == entry['name'] for x in bucket):
                        continue
                    bucket.append(dict(entry))
                    stats['kept'] += 1

    # metroman 未收录、但实测高德可查的线路
    for e in EXTRA_LINES:
        bucket = data.setdefault(e['city'], [])
        if any(x['name'] == e['name'] for x in bucket):
            continue
        bucket.append({'name': e['name']})
        stats['kept'] += 1

    out = {
        'version': 1,
        'source': BASE + '/cities',
        'generated': datetime.date.today().isoformat(),
        'cities': data,
    }
    if args.dry_run:
        print(json.dumps({k: len(v) for k, v in data.items()}, ensure_ascii=False, indent=2))
        print('pages=%d names=%d kept=%d skipped=%d' % (
            stats['pages'], stats['names'], stats['kept'], stats['skipped']))
        return

    with open(args.output, 'w', encoding='utf-8') as f:
        # 最短保存：无空格、单行（浏览器 fetch 与 git 都不需要缩进）
        json.dump(out, f, ensure_ascii=False, separators=(',', ':'))
        f.write('\n')
    print('已写入 %s：%d 个城市、%d 条线路（扫描 %d 页 / %d 个线路名）' % (
        args.output, len(data), stats['kept'], stats['pages'], stats['names']))


if __name__ == '__main__':
    sys.exit(main())
