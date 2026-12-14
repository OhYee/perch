// 拆分 AGY 模型和可选的思考等级，保留裸模型的原始值。
export function parseAgyModel(model) {
  if (!model.includes(':')) return { model };
  const [baseModel, thoughtLevel, extra] = model.split(':');
  if (!baseModel.trim() || !thoughtLevel?.trim() || extra !== undefined) {
    throw Error('Expected an Antigravity CLI model in model:level format');
  }
  if (!['low', 'medium', 'high', 'xhigh'].includes(thoughtLevel)) {
    throw Error('Invalid Antigravity CLI thought level; use low, medium, high or xhigh');
  }
  return { model: baseModel, thoughtLevel };
}
