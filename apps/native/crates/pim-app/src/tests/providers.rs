//! Models that share a name say who serves them.

use super::*;

#[test]
fn the_model_picker_tells_same_named_models_apart() {
    let sol = |provider: &str| json!({ "provider": provider, "id": "gpt-6.1-sol", "name": "GPT-6.1 Sol" });
    let fake = Fake::new();
    fake.answer(
        "GET",
        "/api/model",
        200,
        json!({ "model": sol("openai"), "choices": [sol("openai"), sol("own:ai-gateway")],
                "chatgpt": { "connected": true, "email": null, "error": null },
                "providers": [{ "provider": "own:ai-gateway", "id": "ai-gateway", "name": "AI Gateway", "shared": false }] }),
    );
    let mut h = Harness::boot_with(fake, Arc::new(MemoryStore::new()), scenes::signed_in, true);
    // The scene's own models stand until Pim's are asked for.
    h.rt.state.refresh_agents_and_models();
    h.until("the models", |s| s.models.iter().any(|m| m.name == "GPT-6.1 Sol"));
    h.frames(2);

    let tree = h.rt.accessibility_json().to_string();
    assert!(tree.contains("Model: GPT-6.1 Sol · ChatGPT"), "{tree}");

    h.click("model-trigger");
    let tree = h.rt.accessibility_json().to_string();
    assert!(tree.contains("GPT-6.1 Sol · AI Gateway"), "{tree}");

    h.click("model-option-own:ai-gateway|gpt-6.1-sol");
    let tree = h.rt.accessibility_json().to_string();
    assert!(tree.contains("Model: GPT-6.1 Sol · AI Gateway"), "{tree}");
}
