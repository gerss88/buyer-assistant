const fs = require('node:fs');

class InputError extends Error {}

function parseJson(text, label) {
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    throw new InputError(`${label} должен быть корректным JSON.`);
  }
}

function validateRequest(request) {
  if (!request || typeof request !== 'object' || Object.keys(request).length !== 1 ||
      !Array.isArray(request.messages) || request.messages.length < 1 ||
      request.messages.length > 20 || request.messages.length % 2 === 0) {
    throw new InputError('Передайте объект с массивом messages из 1–20 чередующихся сообщений.');
  }

  for (const [index, message] of request.messages.entries()) {
    const role = index % 2 === 0 ? 'user' : 'assistant';
    if (!message || typeof message !== 'object' || Object.keys(message).length !== 2 ||
        message.role !== role || typeof message.text !== 'string' || !message.text.trim()) {
      throw new InputError(`Некорректное сообщение в messages[${index}]. Ожидается роль ${role} и непустое поле text.`);
    }
  }
  return request.messages;
}

function loadCatalog(file, cities, categories) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    throw new InputError(`Не удалось открыть файл каталога (${error.code}).`);
  }
  const catalog = parseJson(text, 'Каталог');
  if (!Array.isArray(catalog) || catalog.length > 250) {
    throw new InputError('Каталог должен быть JSON-массивом не более чем из 250 объявлений.');
  }

  const definitions = new Map(categories.map(category => [category.id, category.attributes]));
  const cityIds = new Set(cities.map(city => city.id));
  const ids = new Set();
  const keys = ['id', 'category', 'title', 'description', 'price_rub', 'city_id', 'attributes'];
  for (const [index, ad] of catalog.entries()) {
    const position = `catalog[${index}]`;
    if (!ad || typeof ad !== 'object' || Object.keys(ad).length !== keys.length ||
        keys.some(key => !Object.hasOwn(ad, key)) || typeof ad.id !== 'string' ||
        !ad.id.length || ids.has(ad.id) || !definitions.has(ad.category) || !cityIds.has(ad.city_id) ||
        typeof ad.title !== 'string' || !ad.title.length || typeof ad.description !== 'string' ||
        !Number.isSafeInteger(ad.price_rub) || ad.price_rub < 1 || !ad.attributes ||
        typeof ad.attributes !== 'object' || Array.isArray(ad.attributes)) {
      throw new InputError(`Некорректное объявление ${position}. Проверьте его поля, справочники и уникальность ID.`);
    }
    ids.add(ad.id);

    const attributes = definitions.get(ad.category) || {};
    for (const [key, value] of Object.entries(ad.attributes)) {
      const definition = Object.hasOwn(attributes, key) ? attributes[key] : undefined;
      const type = typeof value;
      const expectedType = definition?.type === 'integer' ? 'number' : definition?.type;
      if (!['string', 'number', 'boolean'].includes(type) || (type === 'number' && !Number.isFinite(value)) ||
          (expectedType && type !== expectedType) || (definition?.type === 'integer' && !Number.isSafeInteger(value)) ||
          (definition?.minimum != null && value < definition.minimum) ||
          (definition?.maximum != null && value > definition.maximum)) {
        throw new InputError(`Некорректное значение характеристики ${position}.attributes[${JSON.stringify(key)}].`);
      }
    }
  }
  return catalog;
}

module.exports = { InputError, loadCatalog, parseJson, validateRequest };
