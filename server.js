const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { InputError, loadCatalog, parseJson, validateRequest } = require('./input');

const ROOT = __dirname;
const envFile = path.join(ROOT, '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!match || match[1] in process.env) continue;
    process.env[match[1]] = match[2].replace(/^(['"])(.*)\1$/, '$2');
  }
}

const citiesPath = path.join(ROOT, 'data/cities.json');
const categoriesPath = path.join(ROOT, 'data/categories.json');
const cities = JSON.parse(fs.readFileSync(citiesPath, 'utf8'));
const categories = JSON.parse(fs.readFileSync(categoriesPath, 'utf8'));
const catalog = loadCatalog(path.join(ROOT, 'data/catalog.json'), cities, categories);
const cityById = Object.fromEntries(cities.map(city => [city.id, city]));
const categoryById = Object.fromEntries(categories.map(category => [category.id, category]));
const { parseConversation, validateRequirements } = require('./parse');

function json(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

function within(value, constraint) {
  if (value === undefined || value === null || !constraint) return false;
  const expected = constraint.value;
  switch (constraint.operator) {
    case 'min': return typeof value === 'number' && value >= expected;
    case 'max': return typeof value === 'number' && value <= expected;
    case 'min_exclusive': return typeof value === 'number' && value > expected;
    case 'max_exclusive': return typeof value === 'number' && value < expected;
    case 'exact': return typeof value === 'number' && value === expected;
    case 'eq': return typeof value === 'string' && typeof expected === 'string'
      ? value.toLocaleLowerCase('ru') === expected.toLocaleLowerCase('ru')
      : value === expected;
    default: return false;
  }
}

function qualifies(ad, requirements) {
  if (ad.city_id !== requirements.city_id) return false;
  const attributes = ad.attributes || {};
  return requirements.constraints.filter(constraint => constraint.category === ad.category).every(constraint =>
    Object.prototype.hasOwnProperty.call(attributes, constraint.attribute) && within(attributes[constraint.attribute], constraint)
  );
}

function findOptions(requirements, sourceCatalog = catalog) {
  const categoryBudgets = new Map((requirements.category_budgets || []).map(item => [item.category, item.budget_rub]));
  const totalBudget = requirements.budget_rub ?? Number.MAX_SAFE_INTEGER;
  let results = [{ ads: [], total: 0 }];
  for (const category of requirements.categories) {
    const pool = sourceCatalog
      .filter(ad => ad.category === category && qualifies(ad, requirements) && ad.price_rub <= (categoryBudgets.get(category) ?? totalBudget))
      .sort((left, right) => left.price_rub - right.price_rub)
      .slice(0, 3);
    // For any later item, the same bundle with each of the three cheaper items already ranks ahead of it.
    results = results.flatMap(option => pool.map(ad => ({ ads: [...option.ads, ad], total: option.total + ad.price_rub })))
      .filter(option => option.total <= totalBudget)
      .sort((left, right) => left.total - right.total)
      .slice(0, 3);
    if (!results.length) break;
  }
  return results;
}

function describeAttributes(ad) {
  const definitions = categoryById[ad.category]?.attributes || {};
  return Object.entries(ad.attributes || {}).filter(([key]) => Object.hasOwn(definitions, key)).map(([key, value]) => {
    const definition = definitions[key];
    const display = typeof value === 'boolean' ? (value ? 'да' : 'нет') : String(value);
    return `${definition.name || key}: ${display}${definition.unit ? ` ${definition.unit}` : ''}`;
  }).join(', ');
}

function answer(requirements, sourceCatalog = catalog) {
  const missing = [];
  const categoryNames = categories.map(category => category.name).join(', ');
  const cityNames = cities.map(city => city.name).join(', ');
  if (!requirements.categories.length || requirements.unsupported_categories.length) {
    const ask = requirements.unsupported_categories.length
      ? `В каталоге нет категории «${requirements.unsupported_categories.join(', ')}». Что из каталога подобрать: ${categoryNames}?`
      : `Какие товары нужны? В каталоге есть: ${categoryNames}.`;
    missing.push({ field: 'categories', text: ask });
  }
  if (!requirements.city_id || !cityById[requirements.city_id]) {
    const ask = requirements.city_mentioned
      ? `В каталоге пока нет города «${requirements.city_mentioned}». Выберите город: ${cityNames}.`
      : `В каком городе будете забирать товары: ${cityNames}?`;
    missing.push({ field: 'city_id', text: ask });
  }
  const categoryBudgets = new Map((requirements.category_budgets || []).map(item => [item.category, item.budget_rub]));
  const everyCategoryHasBudget = requirements.categories.length > 0 && requirements.categories.every(category => categoryBudgets.has(category));
  if (requirements.budget_rub === null && !everyCategoryHasBudget) {
    const question = requirements.categories.length > 1 ? 'Какой бюджет на весь комплект?' : 'Какой бюджет на эту покупку?';
    missing.push({ field: 'budget_rub', text: `${question}${categoryBudgets.size ? ' Учту и заданные лимиты по товарам.' : ''}` });
  }
  if (requirements.unsupported_constraints?.length) {
    const details = requirements.unsupported_constraints.map(item => {
      const categoryName = categoryById[item.category]?.name || item.category;
      return `«${item.attribute_name}» (${categoryName.toLocaleLowerCase('ru')}: ${item.requested_value})`;
    });
    missing.push({
      field: 'unsupported_constraints',
      text: `Каталог не подтверждает ${details.join(', ')}. Можно изменить требование или продолжить подбор без него.`,
      suggestions: requirements.unsupported_constraints.map(item => ({
        label: `Продолжить без «${item.attribute_name}»`,
        value: `Убери требование «${item.attribute_name}» для категории «${categoryById[item.category]?.name || item.category}» и продолжи подбор без него.`
      }))
    });
  }
  if (missing.length) return { status: 'clarify', questions: missing };

  const options = findOptions(requirements, sourceCatalog);
  if (!options.length) {
    const pools = requirements.categories.map(category => sourceCatalog.filter(ad => ad.category === category && qualifies(ad, requirements) && (!categoryBudgets.has(category) || ad.price_rub <= categoryBudgets.get(category))));
    const unavailable = requirements.categories.filter((category, index) => pools[index].length === 0);
    const place = cityById[requirements.city_id].name;
    const message = unavailable.length
      ? `В городе ${place} нет подходящих объявлений по следующим категориям: ${unavailable.map(category => {
        const name = categoryById[category].name;
        if (!sourceCatalog.some(ad => ad.city_id === requirements.city_id && ad.category === category)) {
          return `${name} (нет объявлений)`;
        }
        return categoryBudgets.has(category)
          ? `${name} (лимит ${categoryBudgets.get(category).toLocaleString('ru-RU')} ₽ и указанные характеристики)`
          : `${name} (не подтверждены указанные характеристики)`;
      }).join(', ')}. Можно уточнить характеристики, изменить лимит или выбрать другой город.`
      : requirements.budget_rub === null
        ? 'Общая стоимость комплекта слишком велика. Уточните лимиты или выберите другие категории.'
        : `Самый недорогой полный комплект в городе ${place} стоит ${pools.reduce((sum, pool) => sum + Math.min(...pool.map(ad => ad.price_rub)), 0).toLocaleString('ru-RU')} ₽ при бюджете ${requirements.budget_rub.toLocaleString('ru-RU')} ₽. Можно увеличить бюджет или изменить условия.`;
    return { status: 'no_match', message };
  }
  return { status: 'ok', options: options.map(option => ({
    listing_ids: option.ads.map(ad => ad.id),
    total_rub: option.total,
    explanation: option.ads.map(ad => {
      const attributes = describeAttributes(ad);
      return `${categoryById[ad.category].name} за ${ad.price_rub.toLocaleString('ru-RU')} ₽${attributes ? ` (${attributes})` : ''}`;
    }).join('; ')
  })) };
}

async function chat(messages, sourceCatalog) {
  const requirements = await parseConversation(messages, {
    cities, categories,
    baseUrl: process.env.LLM_BASE_URL,
    model: process.env.LLM_MODEL,
    apiKey: process.env.LLM_API_KEY,
    userAgent: process.env.LLM_USER_AGENT
  });
  return { result: answer(requirements, sourceCatalog), requirements };
}

const staticFiles = new Map([
  ['/', ['index.html', 'text/html']],
  ['/index.html', ['index.html', 'text/html']],
  ['/styles.css', ['styles.css', 'text/css']],
  ['/app.js', ['app.js', 'text/javascript']]
]);

function createServer(sourceCatalog = catalog) {
  return http.createServer(async (req, res) => {
    try {
      const { pathname } = new URL(req.url, 'http://localhost');
      if (req.method === 'GET' && pathname === '/api/catalog') {
        return json(res, 200, { catalog: sourceCatalog, cities, categories });
      }
      if (req.method === 'POST' && pathname === '/api/chat') {
        const chunks = [];
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > 65536) {
            if (!res.headersSent) json(res, 413, { error: 'Запрос слишком большой. Сократите историю диалога.' });
          } else {
            chunks.push(chunk);
          }
        }
        if (res.headersSent) return;
        const messages = validateRequest(parseJson(Buffer.concat(chunks).toString('utf8'), 'Запрос'));
        return json(res, 200, await chat(messages, sourceCatalog));
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'Метод не поддерживается.' });
      const file = staticFiles.get(pathname);
      if (!file) return json(res, 404, { error: 'Страница не найдена.' });
      const [name, type] = file;
      const data = await fs.promises.readFile(path.join(ROOT, 'public', name));
      res.writeHead(200, { 'Content-Type': `${type}; charset=utf-8`, 'Content-Length': data.length });
      res.end(req.method === 'HEAD' ? undefined : data);
    } catch (error) {
      if (res.destroyed || res.headersSent) return;
      if (error instanceof InputError) return json(res, 400, { error: error.message });
      console.error(error.message);
      return json(res, 502, { error: error.message || 'Не удалось обработать запрос.' });
    }
  });
}

if (require.main === module) {
  const port = Number(process.env.PORT || 4173);
  const servingCatalog = process.env.CATALOG_PATH ? loadCatalog(process.env.CATALOG_PATH, cities, categories) : catalog;
  const server = createServer(servingCatalog);
  server.listen(port, '127.0.0.1', () => console.log(`Локальный сайт: http://127.0.0.1:${server.address().port}`));
}

module.exports = { answer, chat, createServer, describeAttributes, findOptions, qualifies, validateRequirements, within, catalog, cities, categories };
