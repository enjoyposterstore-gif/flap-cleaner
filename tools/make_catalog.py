#!/usr/bin/env python3
"""dist/<id>@<ver>.tgz -> dist/release/: catalog.json, the package and its icon, for a GitHub release tagged "catalog"
(MGU Store docs/PUBLISHING.md, "2. Catalog"). Upload every file of dist/release/ to that release.

    python3 kit/tools/build.py --store ep_flapclean && python3 tools/make_catalog.py
"""
import hashlib, json, os, shutil, sys

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
REPO = os.environ.get('FLAPCLEAN_REPO', 'enjoyposterstore-gif/flap-cleaner')
APP = 'ep_flapclean'

RU = {
    'title': 'Fuel Log',
    'description': 'Учёт бензина и денег в стиле M: Trip A до сброса, маршрут от Start до Stop, каждая поездка отдельно, '
                   'заправки сами по уровню в баке (сколько залито, сумма, MPG от бака до бака), календарь с расходами по '
                   'дням, статистика за неделю, месяц и год, виджет. Всё синхронизируется с телефоном (страница: смотреть, '
                   'удалять, внести чек) через интернет службы YouTube. Мили, галлоны, доллары и MPG; цена бензина в '
                   'настройках или с телефона. В фоне, как Flap Cleaner, стирает ошибки нижних жалюзи радиатора 13822A и '
                   '138204: после запуска каждую секунду до успеха, потом раз в минуту и при выключении двигателя.',
}


def sha(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for block in iter(lambda: f.read(1 << 20), b''):
            h.update(block)
    return h.hexdigest()


def main():
    spec = json.load(open(os.path.join(ROOT, 'apps', APP, 'app.json'), encoding='utf-8'))
    ver = spec['version']
    pkg = os.path.join(ROOT, 'dist', '%s@%s.tgz' % (APP, ver))
    if not os.path.exists(pkg):
        sys.exit('build it first: python3 kit/tools/build.py --store ' + APP)
    out = os.path.join(ROOT, 'dist', 'release')
    shutil.rmtree(out, ignore_errors=True)
    os.makedirs(out)
    name = os.path.basename(pkg)
    shutil.copy(pkg, os.path.join(out, name))
    icon = APP + '.png'
    shutil.copy(os.path.join(ROOT, 'apps', APP, 'icon.png'), os.path.join(out, icon))
    base = 'https://github.com/%s/releases/download/catalog/' % REPO
    catalog = {'schema': 2, 'components': [{
        'id': APP, 'kind': 'app', 'title': spec['title'], 'description': spec['description'],
        'author': REPO.split('/')[0], 'version': ver,
        'artifact': {'name': name, 'size': os.path.getsize(pkg), 'sha256': sha(pkg), 'url': base + name},
        'uninstallable': True, 'mguHmi': spec.get('mguHmi', ['ID7']),
        'icon': icon, 'iconSha256': sha(os.path.join(out, icon)),
        'texts': {'ru': RU},
    }]}
    with open(os.path.join(out, 'catalog.json'), 'w', encoding='utf-8', newline='\n') as f:
        json.dump(catalog, f, indent=2, ensure_ascii=False)
        f.write('\n')
    for n in sorted(os.listdir(out)):
        print('%-28s %9d  %s' % (n, os.path.getsize(os.path.join(out, n)), sha(os.path.join(out, n))[:16]))


if __name__ == '__main__':
    main()
