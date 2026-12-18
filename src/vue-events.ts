import ts from 'typescript'

export type EmitSite={
  kind:'emit'|'emitDecl'; name:string; offset:number; end:number
  callee?:{start:number;end:number}; owner?:string
}

function binds(name:ts.BindingName,text:string):boolean{
  return ts.isIdentifier(name)?name.text===text:name.elements.some(e=>!ts.isOmittedExpression(e)&&binds(e.name,text))
}

// 仅认可顶层宏绑定；参数、循环变量或块级声明同名时，调用不属于这个组件事件。
function shadowed(node:ts.Node,name:string,except?:ts.VariableDeclaration){
  const declares=(list:ts.VariableDeclarationList)=>list.declarations.some(d=>d!==except&&binds(d.name,name))
  for(let scope=node.parent;scope;scope=scope.parent){
    if(ts.isFunctionLike(scope)){
      if(scope.parameters.some(p=>binds(p.name,name)))return true
      if(ts.isFunctionExpression(scope)&&scope.name?.text===name)return true
    }
    if(ts.isCatchClause(scope)&&scope.variableDeclaration&&binds(scope.variableDeclaration.name,name))return true
    if((ts.isForOfStatement(scope)||ts.isForInStatement(scope)||ts.isForStatement(scope))&&scope.initializer&&ts.isVariableDeclarationList(scope.initializer)&&declares(scope.initializer))return true
    if(!ts.isBlock(scope)&&!ts.isSourceFile(scope))continue
    for(const stmt of scope.statements){
      if(ts.isVariableStatement(stmt)&&declares(stmt.declarationList))return true
      if((ts.isFunctionDeclaration(stmt)||ts.isClassDeclaration(stmt)||ts.isImportEqualsDeclaration(stmt))&&stmt.name?.text===name)return true
      if(ts.isImportDeclaration(stmt)&&stmt.importClause){
        const imports=stmt.importClause.namedBindings
        if(stmt.importClause.name?.text===name||imports&&(ts.isNamespaceImport(imports)?imports.name.text===name:imports.elements.some(e=>e.name.text===name)))return true
      }
    }
  }
  return false
}

function enclosingFunction(node:ts.Node){
  for(let p=node.parent;p;p=p.parent){
    if(!ts.isFunctionLike(p))continue
    if(p.name&&ts.isIdentifier(p.name))return p.name.text
    if(ts.isVariableDeclaration(p.parent)&&ts.isIdentifier(p.parent.name))return p.parent.name.text
    break
  }
}

export function collectEmits(ast:ts.SourceFile,base:number){
  const sites:EmitSite[]=[]
  const aliases=new Map<string,ts.VariableDeclaration>()
  function record(node:ts.Identifier|ts.StringLiteralLike,call?:ts.CallExpression){
    if(!node.text)return
    const quote=ts.isIdentifier(node)?0:1
    sites.push({kind:call?'emit':'emitDecl',name:node.text,offset:base+node.getStart(ast)+quote,end:base+node.end-quote,
      callee:call?{start:base+call.expression.getStart(ast),end:base+call.expression.end}:undefined,owner:call?enclosingFunction(call):undefined})
  }
  function macro(node:ts.Expression,decl?:ts.VariableDeclaration){
    if(!ts.isCallExpression(node)||!ts.isIdentifier(node.expression)||node.expression.text!=='defineEmits'||shadowed(node,'defineEmits'))return
    if(decl&&ts.isIdentifier(decl.name))aliases.set(decl.name.text,decl)
    const arg=node.arguments[0],type=node.typeArguments?.[0]
    if(arg&&ts.isArrayLiteralExpression(arg))for(const el of arg.elements)if(ts.isStringLiteralLike(el))record(el)
    const members=type&&ts.isTypeLiteralNode(type)?type.members:arg&&ts.isObjectLiteralExpression(arg)?arg.properties:[]
    for(const member of members){
      if(ts.isCallSignatureDeclaration(member)){
        const event=member.parameters[0]?.type
        if(event&&ts.isLiteralTypeNode(event)&&ts.isStringLiteral(event.literal))record(event.literal)
      }else if(member.name&&(ts.isIdentifier(member.name)||ts.isStringLiteral(member.name)))record(member.name)
    }
  }
  for(const stmt of ast.statements){
    if(ts.isExpressionStatement(stmt))macro(stmt.expression)
    if(ts.isVariableStatement(stmt))for(const d of stmt.declarationList.declarations)if(d.initializer)macro(d.initializer,d)
  }
  function visit(node:ts.Node){
    if(ts.isCallExpression(node)&&ts.isIdentifier(node.expression)){
      const name=node.expression.text,decl=aliases.get(name),arg=node.arguments[0]
      if(decl&&arg&&ts.isStringLiteralLike(arg)&&!shadowed(node,name,decl))record(arg,node)
    }
    ts.forEachChild(node,visit)
  }
  if(aliases.size)visit(ast)
  return sites
}
