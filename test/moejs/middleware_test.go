package moejstest

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/MoeForge/moejs"
)

func loadLinkedMiddleware(t *testing.T) (*moejs.Runtime, *moejs.Module) {
	t.Helper()
	root, err := filepath.Abs("../..")
	if err != nil {
		t.Fatal(err)
	}

	compiled := make(map[string]*moejs.Module)
	compileFile := func(absPath string) (*moejs.Module, error) {
		if mod := compiled[absPath]; mod != nil {
			return mod, nil
		}
		raw, readErr := os.ReadFile(absPath)
		if readErr != nil {
			return nil, readErr
		}
		mod, compileErr := moejs.Compile(absPath, string(raw))
		if compileErr != nil {
			return nil, compileErr
		}
		compiled[absPath] = mod
		return mod, nil
	}

	entryPath := filepath.Join(root, "session-rollover.middleware.js")
	entry, err := compileFile(entryPath)
	if err != nil {
		t.Fatalf("moejs 编译入口失败: %v", err)
	}

	linked, err := moejs.Link(entry, func(ref moejs.Referrer, specifier string) (*moejs.Module, error) {
		baseDir := filepath.Dir(ref.Name())
		target := filepath.Clean(filepath.Join(baseDir, specifier))
		return compileFile(target)
	})
	if err != nil {
		t.Fatalf("moejs 模块链接失败: %v", err)
	}

	rt := moejs.NewRuntime(moejs.Options{})
	if err := rt.Load(linked); err != nil {
		t.Fatalf("moejs 加载失败: %v", err)
	}
	return rt, linked
}

func TestResponsesAndProviderIsolationInRealMoejs(t *testing.T) {
	rt, mod := loadLinkedMiddleware(t)
	onRequest, err := mod.Hook("onRequest")
	if err != nil {
		t.Fatalf("查找 onRequest 失败: %v", err)
	}
	onProvider, err := mod.Hook("onProvider")
	if err != nil {
		t.Fatalf("查找 onProvider 失败: %v", err)
	}

	// 构造 18 轮 Codex Responses 请求，验证真实 moejs 沙箱内完成折叠与会话键轮换
	input := []any{
		map[string]any{
			"type":    "message",
			"role":    "developer",
			"content": []any{map[string]any{"type": "input_text", "text": "System instructions."}},
		},
	}
	for turn := 1; turn <= 18; turn++ {
		input = append(input, map[string]any{
			"type":    "message",
			"role":    "user",
			"content": []any{map[string]any{"type": "input_text", "text": "USER_TURN_" + string(rune('A'+turn-1))}},
		})
		if turn < 18 {
			input = append(input, map[string]any{
				"type":    "message",
				"role":    "assistant",
				"content": []any{map[string]any{"type": "output_text", "text": "OK"}},
			})
		}
	}

	options := map[string]any{
		"enabled": false,
		"providers": map[string]any{
			"new-provider-10": map[string]any{
				"enabled": true,
				"archive": map[string]any{
					"promptPreset": "en-default",
				},
			},
		},
	}
	body := map[string]any{
		"model":            "group/gpt-6.1-sol",
		"prompt_cache_key": "moejs-sess-001",
		"input":            input,
	}

	// 1. onRequest 在存在 providers 映射时应延迟放行（返回 undefined -> nil）
	reqBodyVal, err := rt.FromGo(body)
	if err != nil {
		t.Fatal(err)
	}
	reqCtxVal, err := rt.FromGo(map[string]any{
		"protocol": "responses",
		"agent":    "codex",
		"model":    "group/gpt-6.1-sol",
		"path":     "/v1/responses",
		"options":  options,
		"state":    map[string]any{},
	})
	if err != nil {
		t.Fatal(err)
	}
	reqOut, err := rt.Call(onRequest, reqBodyVal, reqCtxVal)
	if err != nil {
		t.Fatalf("moejs 调用 onRequest 失败: %v", err)
	}
	reqGo, err := rt.ToGo(reqOut)
	if err != nil {
		t.Fatal(err)
	}
	if reqGo != nil {
		t.Fatalf("providers 模式下 onRequest 应延迟放行，实际返回: %#v", reqGo)
	}

	// 2. onProvider 命中受限渠道 new-provider-10 时完成无损折叠
	provCtxVal, err := rt.FromGo(map[string]any{
		"protocol": "responses",
		"agent":    "codex",
		"model":    "group/gpt-6.1-sol",
		"path":     "/v1/responses",
		"options":  options,
		"state":    map[string]any{},
		"provider": map[string]any{"id": "new-provider-10", "model": "gpt-6.1-sol"},
	})
	if err != nil {
		t.Fatal(err)
	}
	provOut, err := rt.Call(onProvider, reqBodyVal, provCtxVal)
	if err != nil {
		t.Fatalf("moejs 调用 onProvider 失败: %v", err)
	}
	provGo, err := rt.ToGo(provOut)
	if err != nil {
		t.Fatal(err)
	}
	parsed, ok := provGo.(map[string]any)
	if !ok {
		t.Fatalf("期望返回对象，实际: %T", provGo)
	}

	nextKey, _ := parsed["prompt_cache_key"].(string)
	if nextKey == "" || nextKey == "moejs-sess-001" {
		t.Fatalf("moejs 中 prompt_cache_key 未轮换: %q", nextKey)
	}
	nextInput, _ := parsed["input"].([]any)
	userCount := 0
	for _, item := range nextInput {
		obj, ok := item.(map[string]any)
		if ok && obj["role"] == "user" {
			userCount++
		}
	}
	if userCount >= 18 {
		t.Fatalf("moejs 中折叠后用户轮次应 < 18，实际 %d", userCount)
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(nextInput); err != nil {
		t.Fatal(err)
	}
	encodedText := buf.String()
	if !strings.Contains(encodedText, "<archived_history ") {
		t.Fatalf("moejs 折叠输出应包含无 magpie 关键词的 <archived_history> 标签")
	}
	if strings.Contains(strings.ToLower(encodedText), "magpie") {
		t.Fatalf("moejs 折叠输出不应包含 magpie 关键词")
	}
	if !strings.Contains(encodedText, "[Read-only history archive:") {
		t.Fatalf("moejs 应应用渠道配置的 en-default 英文预设提示词")
	}
}

func TestModelTurnsPrecisionCountingInRealMoejs(t *testing.T) {
	rt, mod := loadLinkedMiddleware(t)
	onRequest, err := mod.Hook("onRequest")
	if err != nil {
		t.Fatalf("查找 onRequest 失败: %v", err)
	}

	options := map[string]any{
		"enabled": true,
		"watermarks": map[string]any{
			"stepCountMode": "model-turns",
		},
	}

	// 1. 单次并发 100 个工具调用仅算 1 段模型输出，moejs 中应原样透传（返回 nil）
	parallelInput := []any{
		map[string]any{
			"type":    "message",
			"role":    "user",
			"content": []any{map[string]any{"type": "input_text", "text": "run parallel"}},
		},
	}
	for i := 1; i <= 100; i++ {
		parallelInput = append(parallelInput, map[string]any{
			"type":      "function_call",
			"call_id":   "p_" + string(rune('a'+(i%26))) + "_" + string(rune('0'+(i/10)%10)) + string(rune('0'+i%10)),
			"name":      "t",
			"arguments": "{}",
		})
	}
	for i := 1; i <= 100; i++ {
		parallelInput = append(parallelInput, map[string]any{
			"type":    "function_call_output",
			"call_id": "p_" + string(rune('a'+(i%26))) + "_" + string(rune('0'+(i/10)%10)) + string(rune('0'+i%10)),
			"output":  "ok",
		})
	}
	pBodyVal, err := rt.FromGo(map[string]any{"model": "gpt-6.1-sol", "input": parallelInput})
	if err != nil {
		t.Fatal(err)
	}
	pCtxVal, err := rt.FromGo(map[string]any{
		"protocol": "responses",
		"agent":    "codex",
		"model":    "gpt-6.1-sol",
		"path":     "/v1/responses",
		"options":  options,
		"state":    map[string]any{},
	})
	if err != nil {
		t.Fatal(err)
	}
	pOut, err := rt.Call(onRequest, pBodyVal, pCtxVal)
	if err != nil {
		t.Fatalf("moejs 并行测试调用失败: %v", err)
	}
	pGo, err := rt.ToGo(pOut)
	if err != nil {
		t.Fatal(err)
	}
	if pGo != nil {
		t.Fatalf("model-turns 模式下单次并发 100 工具调用仅 1 段模型输出，应原样透传，实际触发改写")
	}

	// 2. 单轮 95 次串行工具调用 = 95 段模型输出，moejs 中应触发轮内折叠并降至 < 90 段
	serialInput := []any{
		map[string]any{
			"type":    "message",
			"role":    "user",
			"content": []any{map[string]any{"type": "input_text", "text": "run serial"}},
		},
	}
	for i := 1; i <= 95; i++ {
		cid := "s_" + string(rune('0'+(i/10)%10)) + string(rune('0'+i%10))
		serialInput = append(serialInput,
			map[string]any{"type": "function_call", "call_id": cid, "name": "t", "arguments": "{}"},
			map[string]any{"type": "function_call_output", "call_id": cid, "output": "ok"},
		)
	}
	sBodyVal, err := rt.FromGo(map[string]any{"model": "gpt-6.1-sol", "input": serialInput})
	if err != nil {
		t.Fatal(err)
	}
	sCtxVal, err := rt.FromGo(map[string]any{
		"protocol": "responses",
		"agent":    "codex",
		"model":    "gpt-6.1-sol",
		"path":     "/v1/responses",
		"options":  options,
		"state":    map[string]any{},
	})
	if err != nil {
		t.Fatal(err)
	}
	sOut, err := rt.Call(onRequest, sBodyVal, sCtxVal)
	if err != nil {
		t.Fatalf("moejs 串行测试调用失败: %v", err)
	}
	sGo, err := rt.ToGo(sOut)
	if err != nil {
		t.Fatal(err)
	}
	parsed, ok := sGo.(map[string]any)
	if !ok {
		t.Fatalf("95 段串行模型输出应触发折叠，实际返回 %#v", sGo)
	}
	nextInput, _ := parsed["input"].([]any)
	callCount := 0
	for _, item := range nextInput {
		obj, ok := item.(map[string]any)
		if ok && obj["type"] == "function_call" {
			callCount++
		}
	}
	if callCount >= 90 {
		t.Fatalf("moejs 折叠后剩余串行工具调用数应 < 90，实际 %d", callCount)
	}
}
