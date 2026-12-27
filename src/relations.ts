import ts from 'typescript'
import {vueSource} from './vue-source'
import type {Anchor,Finding} from './analysis'

export type Relation={from:Anchor;to:Finding;kind:'引用'|'监听'|'传值'|'调用'|'转换'|'写入'|'控制'|'导航';basis:'语言服务'|'静态'|'候选';line:number;owner?:{name:string;offset:number}}

// 每次查询独立持有；保留同一行不同列及不同来源的关系，方向不可由展示顺序推断。
export class Relations {
  private edges=new Map<string,Relation>()
  add(edge:Relation){
    const {from,to,kind,basis}=edge
    this.edges.set(JSON.stringify([from.uri,from.offset,to.uri,to.offset,kind,basis,to.text]),edge)
  }
  from(anchor:Anchor){return [...this.edges.values()].filter(e=>e.from.uri===anchor.uri&&e.from.offset===anchor.offset)}
  impact(anchor:Anchor,scene?:string){
    const groups=new Map<string,Relation[]>()
    for(const edge of this.from(anchor)){
      if(!['引用','传值','监听'].includes(edge.kind))continue
      const name=!scene?'直接影响':!edge.to.scene?'场景待确认':edge.to.scene===scene?'当前场景':'其他场景'
      const list=groups.get(name)??[]
      list.push(edge);groups.set(name,list)
    }
    return groups
  }
  get dependencies(){return new Set([...this.edges.values()].flatMap(e=>[e.from.uri,e.to.uri]))}
}

// 由引用所在的最小具名计算或函数继续反查消费者。没有所属符号时在该使用点结束。
export function consumerInfo(path:string,source:string){
  const vue=/\.vue$/i.test(path)?vueSource(source):undefined
  const script=vue?vue.setup:{base:0,file:ts.createSourceFile(path,source,ts.ScriptTarget.Latest,true)}
  return (offset:number)=>{
    if(!script)return {}
    const {base,file}=script,pos=offset-base
    let token:ts.Node|undefined
    function visit(n:ts.Node){
      if(pos<n.getStart(file)||pos>=n.end)return
      token=n;ts.forEachChild(n,visit)
    }
    visit(file)
    if(!token)return {}
    const parent=token.parent
    if(parent&&(ts.isVariableDeclaration(parent)||ts.isFunctionDeclaration(parent)||ts.isParameter(parent)||ts.isMethodDeclaration(parent)||ts.isBindingElement(parent)||ts.isPropertyDeclaration(parent)||ts.isPropertySignature(parent)||ts.isImportSpecifier(parent)||ts.isImportClause(parent)||ts.isClassDeclaration(parent))&&parent.name===token)return {declaration:true}
    const guards:string[]=[]
    let scene:string|undefined
    let owner:{name:string;offset:number}|undefined
    for(let n:ts.Node|undefined=token;n;n=n.parent){
      if(ts.isCaseClause(n)&&ts.isStringLiteral(n.expression)){
        const statement=n.parent.parent
        if(ts.isSwitchStatement(statement))guards.push(statement.expression.getText(file)+' === '+n.expression.getText(file)+'（可能贯穿）')
      }
      if(ts.isIfStatement(n)||ts.isConditionalExpression(n)){
        const yes=ts.isIfStatement(n)?n.thenStatement:n.whenTrue
        const condition=ts.isIfStatement(n)?n.expression:n.condition
        if(pos>=yes.getStart(file)){
          guards.push((pos<yes.end?'':'非 ')+condition.getText(file))
          if(pos<yes.end&&ts.isBinaryExpression(condition)&&condition.operatorToken.kind===ts.SyntaxKind.EqualsEqualsEqualsToken&&ts.isStringLiteral(condition.right))scene??=condition.right.text
        }
      }
      if(!owner&&(ts.isVariableDeclaration(n)||ts.isFunctionDeclaration(n)||ts.isMethodDeclaration(n)||ts.isPropertyDeclaration(n))&&n.name&&ts.isIdentifier(n.name))owner={name:n.name.text,offset:n.name.getStart(file)+base}
    }
    return {owner,scene,guards:guards.reverse()}
  }
}
