import ts from 'typescript'

export type EmitSite={
  kind:'emit'|'emitDecl'; name:string; offset:number; end:number
  callee?:{start:number;end:number}; owner?:string
}

type MacroTypeDecl=ts.InterfaceDeclaration|ts.TypeAliasDeclaration

function binds(name:ts.BindingName,text:string):boolean{
  return ts.isIdentifier(name)?name.text===text:name.elements.some(e=>!ts.isOmittedExpression(e)&&binds(e.name,text))
}

// 仅认可顶层宏绑定；参数、循环变量或块级声明同名时，调用不属于这个组件事件。
export function shadowed(node:ts.Node,name:string,except?:ts.VariableDeclaration){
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
        const moduleName=ts.isStringLiteral(stmt.moduleSpecifier)?stmt.moduleSpecifier.text:''
        const macroFromVue=moduleName==='vue'&&(name==='defineEmits'||name==='defineModel'||name==='defineProps')
        if(!macroFromVue){
          const imports=stmt.importClause.namedBindings
          if(stmt.importClause.name?.text===name||imports&&(ts.isNamespaceImport(imports)?imports.name.text===name:imports.elements.some(e=>e.name.text===name)))return true
        }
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
  const localTypes=new Map<string,MacroTypeDecl>()
  for(const stmt of ast.statements){
    if((ts.isInterfaceDeclaration(stmt)||ts.isTypeAliasDeclaration(stmt))&&stmt.name)localTypes.set(stmt.name.text,stmt)
  }
  function record(node:ts.Identifier|ts.StringLiteralLike,call?:ts.CallExpression){
    if(!node.text)return
    const quote=ts.isIdentifier(node)?0:1
    sites.push({kind:call?'emit':'emitDecl',name:node.text,offset:base+node.getStart(ast)+quote,end:base+node.end-quote,
      callee:call?{start:base+call.expression.getStart(ast),end:base+call.expression.end}:undefined,owner:call?enclosingFunction(call):undefined})
  }
  function recordLiteralEvents(type:ts.TypeNode|undefined){
    if(!type)return
    if(ts.isLiteralTypeNode(type)&&ts.isStringLiteral(type.literal))record(type.literal)
    else if(ts.isUnionTypeNode(type)||ts.isIntersectionTypeNode(type))for(const item of type.types)recordLiteralEvents(item)
    else if(ts.isParenthesizedTypeNode(type))recordLiteralEvents(type.type)
  }
  function processMembers(members:readonly ts.TypeElement[]){
    for(const member of members){
      if(ts.isCallSignatureDeclaration(member))recordLiteralEvents(member.parameters[0]?.type)
      else if((ts.isPropertySignature(member)||ts.isMethodSignature(member))&&member.name&&!ts.isComputedPropertyName(member.name)&&(ts.isIdentifier(member.name)||ts.isStringLiteralLike(member.name)))record(member.name)
    }
  }
  function processNode(node:ts.TypeNode,seen:Set<string>){
    if(ts.isTypeLiteralNode(node))processMembers(node.members)
    else if(ts.isIntersectionTypeNode(node)||ts.isUnionTypeNode(node))for(const item of node.types)processNode(item,seen)
    else if(ts.isParenthesizedTypeNode(node))processNode(node.type,seen)
    else if(ts.isTypeReferenceNode(node)){
      const name=ts.isIdentifier(node.typeName)?node.typeName.text:undefined
      const decl=name?localTypes.get(name):undefined
      if(decl)processDecl(decl,seen)
    }
  }
  function processDecl(decl:MacroTypeDecl,seen:Set<string>){
    const key=decl.name?.text??''
    if(seen.has(key))return
    seen.add(key)
    if(ts.isInterfaceDeclaration(decl)){
      processMembers(decl.members)
      for(const clause of decl.heritageClauses??[]){
        for(const type of clause.types){
          const expression=type.expression
          if(ts.isIdentifier(expression)){
            const base=localTypes.get(expression.text)
            if(base)processDecl(base,seen)
          }
        }
      }
    }else processNode(decl.type,seen)
  }
  function macro(node:ts.Expression,decl?:ts.VariableDeclaration){
    if(!ts.isCallExpression(node)||!ts.isIdentifier(node.expression))return
    const name=node.expression.text
    if(name==='defineEmits'){
      if(shadowed(node,'defineEmits'))return
      if(decl&&ts.isIdentifier(decl.name))aliases.set(decl.name.text,decl)
      const arg=node.arguments[0],type=node.typeArguments?.[0]
      if(arg&&ts.isArrayLiteralExpression(arg))for(const el of arg.elements)if(ts.isStringLiteralLike(el))record(el)
      if(type)processNode(type,new Set())
      else if(arg&&ts.isTypeLiteralNode(arg as unknown as ts.TypeNode))processMembers((arg as unknown as ts.TypeLiteralNode).members)
      if(arg&&ts.isObjectLiteralExpression(arg)){
        for(const member of arg.properties){
          if((ts.isPropertyAssignment(member)||ts.isShorthandPropertyAssignment(member)||ts.isMethodDeclaration(member))&&member.name&&!ts.isComputedPropertyName(member.name)){
            if(ts.isIdentifier(member.name)||ts.isStringLiteral(member.name))record(member.name)
          }
        }
      }
      return
    }
    if(name==='defineModel'){
      if(shadowed(node,'defineModel'))return
      const arg=node.arguments[0]
      let modelName:string,offset:number,end:number
      if(arg&&(ts.isStringLiteral(arg)||ts.isNoSubstitutionTemplateLiteral(arg))&&arg.text){
        modelName=arg.text;offset=base+arg.getStart(ast)+1;end=base+arg.end-1
      }else if(!arg||ts.isObjectLiteralExpression(arg)){
        modelName='modelValue';offset=base+node.expression.getStart(ast);end=base+node.expression.end
      }else return
      sites.push({kind:'emitDecl',name:'update:'+modelName,offset,end,
        callee:{start:base+node.expression.getStart(ast),end:base+node.expression.end}})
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
