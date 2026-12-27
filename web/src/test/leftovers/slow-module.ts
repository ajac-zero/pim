export {};

await new Promise((resolve) => setTimeout(resolve, 500));
console.warn("loaded after the test ended");
