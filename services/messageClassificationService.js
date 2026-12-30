/**
 * Clasificadores puros de mensajes de texto para el motor WhatsApp.
 * Extraídos de index.js siguiendo el patrón Strangler Fig.
 */

function isExplicitPaymentMessage(text) {
    if (!text) return false;
    const clean = String(text).toLowerCase().trim();
    // Nunca interpretar solicitudes de código, acceso, hogar o soporte como "ya pagué"
    if (/\b(c[oó]digo|godigo|code|2fa|totp|otp|pin|hogar|enlace|link|contrase[nñ]a|clave|correo|perfil|usuario|sesi[oó]n)\b/i.test(clean)) {
        return false;
    }
    const explicitPaymentPhrases = [
        'ya pagu', 'ya realice el pago', 'ya realice pago', 'ya hice el pago', 'ya hice pago',
        'ya transferi', 'ya transferí', 'ya deposite', 'ya deposité', 'ya envie el pago', 'ya envié el pago',
        'ya mande el pago', 'ya mandé el pago', 'ya consigne', 'ya consigné',
        'comprobante de pago', 'comprobante', 'pantallazo del pago', 'aqui esta el pago', 'aquí está el pago',
        'listo el pago', 'ya cancele', 'ya cancelé', 'pagado', 'ya se pago', 'ya se pagó',
        'acabo de pagar', 'acabo de transferir', 'consignado', 'transferido'
    ];
    return explicitPaymentPhrases.some(phrase => clean.includes(phrase));
}

function isAdvisorAwaitingReplyQuestion(rawText) {
    const txt = String(rawText || '').trim();
    if (!txt || txt.length < 6) return false;
    const lower = txt.toLowerCase();
    if (txt.includes('?') || txt.includes('¿')) return true;
    return /\b(una consulta|quiz[aá]s\s+t[uú]|tienes\s+abiert[ao]|me\s+confirmas?|puedes\s+confirmar|conf[ií]rmame|me\s+avisas?|me\s+dices?|me\s+regalas?|puedes\s+revisar|ya\s+te\s+dej[oó]|ya\s+pudiste|te\s+lleg[oó]|te\s+sirvi[oó]|te\s+funcion[oó]|me\s+env[ií]as?|env[ií]ame|cu[aá]l\s+es|en\s+qu[eé]\s+dispositivo|nos\s+pide\s+mensaje\s+de\s+verificaci[oó]n|quedo\s+atento\s+a\s+tu\s+respuesta)\b/i.test(lower);
}

module.exports = {
    isExplicitPaymentMessage,
    isAdvisorAwaitingReplyQuestion
};
