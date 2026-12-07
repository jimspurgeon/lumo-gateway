import { carriesImage, isBlindImageAnswer, extractSseContent } from "./image-guard.mjs";
import assert from "node:assert";

// carriesImage
assert.ok(carriesImage(JSON.stringify({ messages: [{ role: "user", content: [{ type: "text", text: "hi" }, { type: "image_url", image_url: { url: "data:x" } }] }] })));
assert.ok(carriesImage(JSON.stringify({ messages: [{ role: "user", content: [{ type: "file", file: { format: "image/png" } }] }] })));
assert.ok(!carriesImage(JSON.stringify({ messages: [{ role: "user", content: "plain" }] })));
assert.ok(!carriesImage("not json"));
assert.ok(!carriesImage(JSON.stringify({ messages: [{ role: "user", content: [{ type: "text", text: "no image_url here" }] }] })));

// Blind answers observed from Lumo on dropped images
assert.ok(isBlindImageAnswer("I'm not able to see the image — it doesn't appear to have come through in a form I can access, so I can't honestly describe: the sky color"));
assert.ok(isBlindImageAnswer("I can't see the image you've referenced — no visual content was included in what I received."));
assert.ok(isBlindImageAnswer("It appears the image content wasn't successfully included with your message (I only see a reference/placeholder tag)."));
assert.ok(isBlindImageAnswer("The image reference appears to have come through empty"));

// Real answers must NOT match
assert.ok(!isBlindImageAnswer("The top of the image has a light blue sky color, and the bottom shows green (grass/ground)."));
assert.ok(!isBlindImageAnswer("The image shows a red half on top and blue on bottom. Red."));
assert.ok(!isBlindImageAnswer("Red"));
assert.ok(!isBlindImageAnswer(""));
assert.ok(!isBlindImageAnswer("Here's how to embed the placeholder in your HTML template."));

// SSE extraction
const sse = `data: {"choices":[{"delta":{"reasoning_content":"Thinking about the image"}}]}\n\ndata: {"choices":[{"delta":{"content":"I can't see the image"}}]}\n\ndata: [DONE]\n`;
assert.equal(extractSseContent(sse), "I can't see the image");
assert.equal(extractSseContent(""), "");
assert.equal(extractSseContent("data: garbage\n"), "");
// Reasoning that muses "can't render images" must NOT poison detection when
// the visible answer is a correct description (observed from lumo-max).
const mixedSse = `data: {"choices":[{"delta":{"reasoning_content":"I can't render images directly, so I'll check the pixels somehow. Hmm, the image appears to be a simple split. Actually I can see it visually: top half is red."}}]}\n\ndata: {"choices":[{"delta":{"content":"The top half of the image is red and the bottom half is blue."}}]}\n\ndata: [DONE]\n`;
assert.ok(!isBlindImageAnswer(extractSseContent(mixedSse)), "reasoning mentioning blindness must not flag a correct answer");


// 2026-12-07 sweep regressions: leaked phrases and non-SSE JSON bodies.
assert.ok(isBlindImageAnswer("I'm not able to see the image — it doesn't appear in our conversation."), "doesn't-appear form");
assert.ok(isBlindImageAnswer("I'm not able to see the image referenced — it doesn't appear in what I received."), "doesn't-appear-received form");
const jsonBody = JSON.stringify({ choices: [{ message: { content: "I can't see the image you've referenced — no visual content was included." } }] });
assert.equal(extractSseContent(jsonBody), "I can't see the image you've referenced — no visual content was included.");
assert.ok(isBlindImageAnswer(extractSseContent(jsonBody)), "JSON blind answer must be detected");
const jsonGood = JSON.stringify({ choices: [{ message: { reasoning_content: "I can't render images directly, hmm", content: "The sky is light blue and there is a yellow sun." } }] });
assert.ok(!isBlindImageAnswer(extractSseContent(jsonGood)), "JSON good answer with hesitant reasoning must not flag");


// 2026-12-07 post-restart sweep: this exact answer leaked past 2 retries.
assert.ok(isBlindImageAnswer("I can't actually see image content — only a text reference was provided."), "adverb-gap form leaked on 22:15 sweep");

console.log("image-guard tests: all pass");
