import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { parallelLines, type ChangeLine } from './lines.ts';

test('差异配对保持左右行号，临近的不等长增删不能串过上下文', () => {
  const lines:ChangeLine[]=[
    {type:'del',text:'1',oldNo:1,newNo:null},
    {type:'del',text:'2',oldNo:2,newNo:null},
    {type:'add',text:'3',newNo:1,oldNo:null},
    {type:'context',text:'4',newNo:2,oldNo:3},
    {type:'add',text:'5',newNo:3,oldNo:null},
  ];
  const result=parallelLines(lines);
  assert.deepEqual(result.map(([a,b])=>[a?.text ?? null,b?.text ?? null]),[['1','3'],['2',null],['4','4'],[null,'5']]);
  assert.deepEqual(parallelLines([]),[]);
});