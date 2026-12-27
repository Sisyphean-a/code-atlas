import ts from 'typescript'

// 只有调用形状和请求入口同时匹配才作为请求候选。普通字符串、路由、资源路径不证明网络调用。
export function requestFact(call:ts.CallExpression){
  const callee=call.expression.getText(),arg=call.arguments[0]
  if(!arg)return
  const parts=callee.split(/\??\./),method=parts.at(-1)!
  const request=/^(?:\$?(?:fetch|axios|request)|ofetch|ajax|http)$/i.test(method)
  const http=/^(?:get|post|put|patch|delete|head|options|send)$/i.test(method)
  if(!request&&!http)return
  let value:ts.Expression|undefined=arg
  while(ts.isAsExpression(value)||ts.isParenthesizedExpression(value)||ts.isSatisfiesExpression(value))value=value.expression
  if(ts.isObjectLiteralExpression(value)){
    const prop=value.properties.slice().reverse().find(p=>ts.isSpreadAssignment(p)||p.name&&(ts.isComputedPropertyName(p.name)||p.name.getText().replace(/^['"]|['"]$/g,'')==='url'))
    value=prop&&ts.isPropertyAssignment(prop)&&!ts.isComputedPropertyName(prop.name)?prop.initializer:undefined
  }
  const endpoint=value&&ts.isStringLiteralLike(value)?value.text:undefined
  if(endpoint&&/\.(?:png|jpe?g|gif|svg|webp|ico|bmp|avif|woff2?|ttf|eot|mp[34]|webm|pdf|css|mjs?|jsx?)(?:[?#].*)?$/i.test(endpoint))return
  if(!request&&!parts.slice(0,-1).some(p=>/axios|http|request|api|client|service/i.test(p))&&!(endpoint&&/^(?:\/|https?:\/\/)/.test(endpoint)))return
  return {callee,endpoint}
}
