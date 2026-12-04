import {test} from 'node:test';
import assert from 'node:assert/strict';
import {materialize} from '../dist/field-data.js';
import {makeChanges} from '../dist/drawing-deltas.js';

test('capture committed before editor write stays attached after reopening; intentional removal stays removed',()=>{
  const initial=makeChanges(null,{shapes:[{id:'line',type:'crack',photos:[]}]},'camera');
  const rows=initial.map(op=>({payload:{type:'edit',op}}));
  rows.push({payload:{type:'media',photoId:'p',recordId:'line',preview:{name:'x.jpg',mime:'image/jpeg',created:12,bytes:23}}});
  const resumed=materialize(rows);
  assert.deepEqual(resumed.shapes[0].photos.map(p=>p.id),['p']);
  const edited=structuredClone(resumed);
  edited.shapes[0].photos=[];
  const removed=makeChanges(resumed,edited,'camera');
  rows.push(...removed.map(op=>({payload:{type:'edit',op}})));
  assert.deepEqual(materialize(rows).shapes[0].photos,[]);
});
