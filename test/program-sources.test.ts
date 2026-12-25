import assert from "node:assert/strict";
import test from "node:test";
import { programInput, programQuery, programSeeds } from "../src/program-sources.js";
const base = {programKey:"opportunity",name:"Opportunity scan",sources:["apple-app-store","google-play"],seedTerms:["scheduling"],googlePlayCategories:["BUSINESS","BUSINESS"],market:{minDownloads:1000000,minRatingCount:1000,maxRating:3.5}};
test("continuous program plans distinct store tasks with explicit filters and review extraction",()=>{
 const p=programInput.parse(base);
 assert.deepEqual(programSeeds(p,"google-play"),["BUSINESS"]);
 const a=programQuery(p,"apple-app-store","scheduling","p","s");
 const g=programQuery(p,"google-play","BUSINESS","p","s");
 assert.equal(g.category,"BUSINESS"); assert.equal(g.min_downloads,1e6);
 assert.equal(a.min_downloads,undefined); assert.equal(a.min_rating_count,1000);
 assert.equal(g.max_rating,3.5); assert.equal(a.include_listings,true);
 for (const q of [a,g]) {assert.equal((q.ai_extraction as Record<string,unknown>).profile,"review-v1"); assert.equal(q.review_limit,25);}
});
test("invalid category, missing seeds, and excessive scan frequency fail before tasks are saved",()=>{
 for(const input of [{...base,googlePlayCategories:[]},{...base,googlePlayCategories:["bad"]},{...base,seedTerms:[]},{...base,scanInterval:"30s"}]) assert.equal(programInput.safeParse(input).success,false);
 assert.equal(programInput.safeParse({...base,sources:["google-play"],seedTerms:[]}).success,true);
});
test("legacy Apple and non-marketplace programs keep their existing query structure",()=>{
 const p=programInput.parse({...base,sources:["apple-app-store","hacker-news"],market:undefined});
 assert.equal(programQuery(p,"apple-app-store","scheduling","p","s").review_limit,100);
 assert.equal(programQuery(p,"hacker-news","scheduling","p","s").ai_extraction,undefined);
});
