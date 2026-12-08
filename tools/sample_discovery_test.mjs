import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {test} from 'node:test';
import {findPeople,peopleDiscoveryHtml} from '../assets/js/lib/peopleDiscovery.js';
const seed=JSON.parse(await readFile(new URL('../assets/server/platform_seed.json',import.meta.url),'utf8'));
const samples=seed.profiles.filter(profile=>profile.sampleBatch==='women-tennis-20261208');
const posts=seed.posts.slice().sort((a,b)=>new Date(b.createdAt)-new Date(a.createdAt));
const data={profiles:seed.profiles,posts,viewer:null,profilePath:profile=>'/user/'+profile.handle,isFollowing:()=>false};

test('every new fictional voice can be found by its exact public handle and labelled name',()=>{
  assert.equal(samples.length,6);
  for(const profile of samples){
    const result=findPeople(seed.profiles,posts,null,'@'+profile.handle);
    assert.equal(result.items.length,1);assert.equal(result.items[0].id,profile.id);
    const html=peopleDiscoveryHtml({open:true,query:'@'+profile.handle},data,false);
    assert.match(html,/\(Sample\)/);assert.ok(html.includes('/user/'+profile.handle));
    assert.match(html,/Sign in to follow/);
  }
});

test('new samples are discoverable without generating fake follows or excluding real members',()=>{
  const fictionalMember={id:'member_fictional',handle:'fictionalreal',displayName:'Fictional Real Member',personalProfile:true};
  assert.equal(findPeople([...seed.profiles,fictionalMember],posts,null,'fictionalreal').items[0].id,fictionalMember.id);
  const newIds=new Set(samples.map(profile=>profile.id));
  assert.equal(seed.sampleFollows.some(([actor,target])=>newIds.has(actor)||newIds.has(target)),false);
  assert.equal(seed.sampleLikes.some(([actor])=>newIds.has(actor)),false);
  const suggestions=findPeople(seed.profiles,posts,null).items;
  assert.ok(suggestions.some(profile=>profile.id==='u_sample_niarowan'));
  assert.ok(suggestions.some(profile=>profile.id==='u_sample_leahvale'));
});
