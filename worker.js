export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/scan" && request.method === "POST") {
      try {
        if (!env.GEMINI_API_KEY) {
          return jsonResponse({ error: "Falta configurar GEMINI_API_KEY en Cloudflare." }, 500);
        }

        const { imageBase64, mimeType } = await request.json();
        if (!imageBase64) {
          return jsonResponse({ error: "No se recibió ninguna imagen." }, 400);
        }

        // 1. Obtener catálogo oficial de amor.de (hasta 500 productos)
        const catalog = await fetchAmorCatalog();
        if (!catalog.length) {
          return jsonResponse({ error: "No se pudo cargar el catálogo de amor.de." }, 502);
        }

        // 2. Preparar índice compacto para el modelo
        const compactCatalog = catalog.map((p) => ({
          handle: p.handle,
          title: p.title,
          type: p.product_type,
          price: p.price,
          sku: p.sku,
          tags: p.tags
        }));

        const prompt = `Eres un experto gemólogo y especialista en el catálogo de joyería de Amor (amor.de).
Analiza la joya que aparece en la fotografía del usuario (fíjate en el tipo de pieza: pendiente de botón, aro, collar, pulsera, anillo; color del metal: plata, dorado, oro rosa; forma y talla de la piedra: cuadrada/princesa, redonda, corazón, perla, pavé; número de garras y proporciones).
Compara esas características visuales con el siguiente catálogo oficial de Amor y devuelve las 3 coincidencias más probables ordenadas de mayor a menor probabilidad.

Catálogo disponible:
${JSON.stringify(compactCatalog)}

Responde ÚNICAMENTE con un objeto JSON válido con esta estructura exacta:
{
  "analysis": "Breve descripción técnica en español de la joya detectada en la foto (máximo 20 palabras)",
  "matches": [
    {
      "handle": "handle-exacto-del-catalogo",
      "confidence": 92,
      "reason": "Motivo breve en español de por qué coincide con la foto"
    }
  ]
}`;

        // 3. Llamada a Gemini API
        const geminiRes = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${env.GEMINI_API_KEY}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              contents: [
                {
                  parts: [
                    { text: prompt },
                    {
                      inline_data: {
                        mime_type: mimeType || "image/jpeg",
                        data: imageBase64
                      }
                    }
                  ]
                }
              ],
              generationConfig: {
                temperature: 0.2,
                responseMimeType: "application/json"
              }
            })
          }
        );

        const geminiData = await geminiRes.json();
        if (!geminiRes.ok) {
          return jsonResponse(
            { error: geminiData?.error?.message || "Error al consultar Gemini API." },
            502
          );
        }

        const rawText = geminiData?.candidates?.[0]?.content?.parts?.[0]?.text || "{}";
        const parsed = JSON.parse(rawText);

        // 4. Enriquecer las 3 coincidencias con las fotos y URLs reales del catálogo
        const catalogMap = new Map(catalog.map((item) => [item.handle, item]));
        const enrichedMatches = (parsed.matches || [])
          .map((m) => {
            const product = catalogMap.get(m.handle);
            if (!product) return null;
            return {
              ...product,
              confidence: m.confidence,
              reason: m.reason
            };
          })
          .filter(Boolean);

        return jsonResponse({
          analysis: parsed.analysis || "Análisis completado",
          matches: enrichedMatches
        });
      } catch (err) {
        return jsonResponse({ error: `Error interno: ${err.message}` }, 500);
      }
    }

    return env.ASSETS.fetch(request);
  }
};

async function fetchAmorCatalog() {
  const pages = [1, 2];
  const responses = await Promise.all(
    pages.map((page) =>
      fetch(`https://amor.de/products.json?limit=250&page=${page}`, {
        headers: { "User-Agent": "Mozilla/5.0" },
        cf: { cacheTtl: 3600, cacheEverything: true }
      })
        .then((r) => (r.ok ? r.json() : { products: [] }))
        .catch(() => ({ products: [] }))
    )
  );

  const allProducts = responses.flatMap((d) => d.products || []);
  return allProducts.map((p) => {
    const firstVariant = (p.variants && p.variants[0]) || {};
    const firstImage = (p.images && p.images[0]) || {};
    return {
      id: p.id,
      handle: p.handle,
      title: p.title,
      product_type: p.product_type || "",
      price: firstVariant.price ? `€${firstVariant.price.replace(".", ",")}` : "",
      sku: firstVariant.sku || "Sin SKU",
      tags: Array.isArray(p.tags) ? p.tags.slice(0, 8).join(", ") : "",
      image: firstImage.src || "",
      url: `https://amor.de/products/${p.handle}`
    };
  });
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" }
  });
}
