import { NextRequest, NextResponse } from "next/server";
import { buildSystemPrompt, ENEM_RESPONSE_SCHEMA } from "@/lib/enem-prompt";
import { EssayAnalysisResult, EvaluationMode } from "@/types/essay";
import {
  createServerSupabaseClient,
  isSupabaseServerConfigured,
} from "@/lib/supabase/server";
import { resolveServerAIConfig } from "@/lib/server-ai-config";

const ALLOWED_MIME_TYPES = new Set([
  "application/pdf",
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
]);

const MAX_FILE_SIZE_BYTES = 20 * 1024 * 1024; // 20 MB

export async function POST(request: NextRequest) {
  try {
    if (isSupabaseServerConfigured()) {
      const supabase = await createServerSupabaseClient();
      const {
        data: { user },
        error: authError,
      } = await supabase.auth.getUser();

      if (authError || !user) {
        return NextResponse.json(
          { error: "Acesso negado. Faça login para analisar redações." },
          { status: 401 }
        );
      }
    }

    const formData = await request.formData();
    const file = formData.get("file");
    const texto = (formData.get("texto") as string | null)?.trim() || "";
    const tema = (formData.get("tema") as string | null)?.trim() || "";
    const rawMode = (formData.get("modoAvaliacao") as string | null)?.trim();
    const modoAvaliacao: EvaluationMode =
      rawMode === "qualidade_textual" ? "qualidade_textual" : "nota_enem";
    const clientApiKey = (formData.get("apiKey") as string | null)?.trim() || "";
    const clientModel = (formData.get("model") as string | null)?.trim() || "";
    const { apiKey, model } = resolveServerAIConfig(clientApiKey, clientModel);

    if (!apiKey) {
      return NextResponse.json(
        {
          error:
            "Chave da API Gemini não configurada. Informe sua chave nas Configurações de API ou defina GEMINI_API_KEY no arquivo .env.local.",
        },
        { status: 400 }
      );
    }

    const hasFile = file instanceof File && file.size > 0;
    const hasText = texto.length > 0;

    if (!hasFile && !hasText) {
      return NextResponse.json(
        { error: "Envie um arquivo (imagem ou PDF) ou digite/cole o texto da redação." },
        { status: 400 }
      );
    }

    const parts: Array<{ inline_data: { mime_type: string; data: string } } | { text: string }> =
      [];

    if (hasFile) {
      const mimeType = file.type === "image/jpg" ? "image/jpeg" : file.type;
      if (!ALLOWED_MIME_TYPES.has(file.type)) {
        return NextResponse.json(
          {
            error: `Formato não suportado (${file.type || "desconhecido"}). Envie um arquivo PDF, JPG, PNG ou WebP.`,
          },
          { status: 400 }
        );
      }

      if (file.size > MAX_FILE_SIZE_BYTES) {
        return NextResponse.json(
          { error: "O arquivo excede o limite de 20 MB." },
          { status: 400 }
        );
      }

      const arrayBuffer = await file.arrayBuffer();
      const base64Data = Buffer.from(arrayBuffer).toString("base64");

      const userInstruction = tema
        ? `Analise a redação contida no arquivo anexo seguindo rigorosamente o padrão ENEM/INEP. O tema informado pelo aluno é: "${tema}".`
        : "Analise a redação contida no arquivo anexo seguindo rigorosamente o padrão ENEM/INEP. Identifique o tema automaticamente a partir do texto.";

      parts.push({
        inline_data: {
          mime_type: mimeType,
          data: base64Data,
        },
      });
      parts.push({ text: userInstruction });
    } else {
      if (texto.length < 50) {
        return NextResponse.json(
          { error: "O texto informado é muito curto para uma análise de redação ENEM." },
          { status: 400 }
        );
      }

      const temaLine = tema
        ? `O tema informado pelo aluno é: "${tema}".`
        : "Identifique o tema automaticamente a partir do texto.";

      parts.push({
        text: `Analise a redação abaixo seguindo rigorosamente o padrão ENEM/INEP. ${temaLine}\n\n--- INÍCIO DA REDAÇÃO ---\n${texto}\n--- FIM DA REDAÇÃO ---`,
      });
    }

    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      model
    )}:generateContent?key=${encodeURIComponent(apiKey)}`;

    const generationConfig: Record<string, unknown> = {
      temperature: 0.2,
      maxOutputTokens: 16384,
      response_mime_type: "application/json",
      response_schema: ENEM_RESPONSE_SCHEMA,
    };

    // Modelos 2.5 executam raciocínio interno por padrão, o que aumenta bastante a latência.
    if (/gemini-2\.5-pro/i.test(model)) {
      generationConfig.thinkingConfig = { thinkingBudget: 1024 };
    } else if (/gemini-2\.5/i.test(model)) {
      generationConfig.thinkingConfig = { thinkingBudget: 0 };
    }

    const geminiResponse = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        system_instruction: {
          parts: [{ text: buildSystemPrompt(modoAvaliacao) }],
        },
        contents: [
          {
            role: "user",
            parts,
          },
        ],
        generationConfig,
      }),
    });

    if (!geminiResponse.ok) {
      const errorPayload = await geminiResponse.json().catch(() => ({}));
      const message =
        errorPayload?.error?.message ||
        `Erro na API Gemini (HTTP ${geminiResponse.status}).`;
      return NextResponse.json({ error: message }, { status: geminiResponse.status });
    }

    const data = await geminiResponse.json();
    const candidate = data?.candidates?.[0];
    const finishReason = candidate?.finishReason;
    const rawText = candidate?.content?.parts?.[0]?.text;

    if (finishReason === "MAX_TOKENS") {
      return NextResponse.json(
        {
          error:
            "A resposta da IA atingiu o limite de tamanho antes de concluir a análise. Tente novamente ou selecione outro modelo nas Configurações de API.",
        },
        { status: 502 }
      );
    }

    if (!rawText) {
      return NextResponse.json(
        {
          error:
            "A API não retornou conteúdo estruturado. Verifique se o arquivo está legível.",
        },
        { status: 502 }
      );
    }

    let parsed: EssayAnalysisResult;
    try {
      parsed = JSON.parse(rawText) as EssayAnalysisResult;
    } catch {
      return NextResponse.json(
        {
          error:
            "A IA retornou um JSON inválido ou incompleto. Tente novamente ou troque o modelo nas Configurações de API.",
        },
        { status: 502 }
      );
    }
    parsed.modoAvaliacao = modoAvaliacao;

    // Garante consistência matemática da nota final somando C1..C5
    if (modoAvaliacao === "qualidade_textual") {
      parsed.notaFinal = 0;
      if (Array.isArray(parsed.competencias)) {
        parsed.competencias = parsed.competencias.map((comp) => ({
          ...comp,
          nota: 0,
        }));
      }
    } else if (Array.isArray(parsed.competencias) && parsed.competencias.length === 5) {
      parsed.notaFinal = parsed.competencias.reduce(
        (acc, comp) => acc + (Number(comp.nota) || 0),
        0
      );
    }

    return NextResponse.json({ result: parsed });
  } catch (error) {
    console.error("Erro ao analisar redação:", error);
    return NextResponse.json(
      {
        error:
          error instanceof Error
            ? `Falha interna ao processar a análise: ${error.message}`
            : "Falha interna inesperada ao processar a análise.",
      },
      { status: 500 }
    );
  }
}
