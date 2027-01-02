"""
Makes api/reference/*.json from two public USDA data sets:

  build-reference.py foodkeeper.json sr_legacy_dir

foodkeeper.json   FoodKeeper, the "sheets" JSON from fsis.usda.gov. That site refuses
                  downloads by script; public copies on GitHub are the same file.
sr_legacy_dir     FoodData Central "SR Legacy" CSV, unpacked
                  (https://fdc.nal.usda.gov/download-datasets/).
"""
import csv, json, os, re, sys

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'reference')
DAYS = {'Hours': 1 / 24, 'Days': 1, 'Weeks': 7, 'Months': 30, 'Year': 365, 'Years': 365}


def days(row, *fields):
    """The longest time these columns allow; the shorter one where two of them have a time."""
    found = []
    for f in fields:
        longest, unit = row.get(f + '_Max') or row.get(f + '_Min'), row.get(f + '_Metric')
        if longest and unit in DAYS:
            found.append(max(1, round(longest * DAYS[unit])))
    return min(found, default=None)


def foodkeeper(path):
    sheets = {s['name']: [{k: v for c in row for k, v in c.items()} for row in s['data']] for s in json.load(open(path))['sheets']}
    categories = {c['ID']: ', '.join(filter(None, [c['Category_Name'], c['Subcategory_Name']])) for c in sheets['Category']}
    foods = []
    for p in sheets['Product']:
        # DOP: counted from the day it was bought
        food = {
            'id': int(p['ID']), 'name': ', '.join(t.strip() for t in (p['Name'], p['Name_subtitle']) if t),
            'category': categories[p['Category_ID']], 'keywords': p['Keywords'] or '',
            'pantry': days(p, 'DOP_Pantry', 'Pantry'), 'fridge': days(p, 'DOP_Refrigerate', 'Refrigerate'),
            'freezer': days(p, 'DOP_Freeze', 'Freeze'), 'opened': days(p, 'Refrigerate_After_Opening') or days(p, 'Pantry_After_Opening'),
        }
        if any(food[k] for k in ('pantry', 'fridge', 'freezer', 'opened')):
            foods.append(food)
    return foods


UNITS = [('cup', r'^cups?\b'), ('tbsp', r'^(tbsp|tablespoons?)\b'), ('tsp', r'^(tsp|teaspoons?)\b')]
PIECES = ['extra large', 'small', 'medium', 'large', 'jumbo', 'clove', 'slice', 'stalk', 'leaf', 'ear', 'head', 'bunch', 'sprig',
          'stick', 'fruit', 'potato', 'pepper', 'breast', 'thigh', 'fillet', 'strip', 'link', 'patty', 'can', 'piece', 'spear', 'item', 'each', 'whole']


def weights(folder):
    def read(name):
        return csv.DictReader(open(os.path.join(folder, name), encoding='utf-8'))
    portions = {}
    for r in read('food_portion.csv'):
        text = (r['modifier'] or r['portion_description']).strip()
        amount, grams = float(r['amount'] or 1), float(r['gram_weight'] or 0)
        if not amount or not grams:
            continue
        unit = next((u for u, pattern in UNITS if re.match(pattern, text, re.I)), None)
        rest = re.sub(dict(UNITS)[unit], '', text, flags=re.I) if unit else None
        if not unit:
            unit = next((p for p in PIECES if re.match(rf'{p}(es|ves|s)?\b', text, re.I)), None)
            if not unit:
                continue
            rest = re.sub(rf'^{unit}(es|ves|s)?\b', '', text, flags=re.I)
        portions.setdefault(r['fdc_id'], []).append([unit, rest.strip(' ,()'), round(grams / amount, 2)])
    skip = {'3', '8', '21', '22', '25', '35', '36'}  # baby food, fast food, restaurant meals...
    # produce: what is bought by the piece, fruit, vegetables and eggs
    return [{'name': f['description'], **({'produce': True} if f['food_category_id'] in ('9', '11') or f['description'].startswith('Egg, whole, raw') else {}), 'weights': portions[f['fdc_id']]}
            for f in read('food.csv') if f['fdc_id'] in portions and f['food_category_id'] not in skip]


for name, data in (('foodkeeper', foodkeeper(sys.argv[1])), ('food-weights', weights(sys.argv[2]))):
    with open(os.path.join(OUT, name + '.json'), 'w') as f:
        f.write('[\n' + ',\n'.join(json.dumps(d, ensure_ascii=False, separators=(',', ':')) for d in data) + '\n]\n')
    print(name, len(data))
