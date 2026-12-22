"""Languages validated by the bundled Qwen3 TTS base model."""

LANGUAGES = {
    'en': ('english', 'English'),
    'zh': ('chinese', 'Chinese'),
    'de': ('german', 'German'),
    'it': ('italian', 'Italian'),
    'pt': ('portuguese', 'Portuguese'),
    'es': ('spanish', 'Spanish'),
    'ja': ('japanese', 'Japanese'),
    'ko': ('korean', 'Korean'),
    'fr': ('french', 'French'),
    'ru': ('russian', 'Russian'),
}

NOVEL_PROMPTS = {
    'en': ('Turn toward the window, then return to your original position.', 'The first part is finished. We can take a moment to check the details. When everything looks right, save the result and close the window.'),
    'zh': ('请转向窗户，然后回到原来的位置。', '第一部分已经完成。我们可以花一点时间检查细节。一切确认无误后，请保存结果并关闭窗口。'),
    'de': ('Drehen Sie sich zum Fenster und kehren Sie dann in Ihre ursprüngliche Position zurück.', 'Der erste Teil ist fertig. Wir können uns einen Moment Zeit nehmen, um die Details zu prüfen. Wenn alles richtig aussieht, speichern Sie das Ergebnis und schließen Sie das Fenster.'),
    'it': ('Girati verso la finestra, poi torna nella posizione originale.', 'La prima parte è terminata. Possiamo prenderci un momento per controllare i dettagli. Quando tutto sembra corretto, salva il risultato e chiudi la finestra.'),
    'pt': ('Vire-se para a janela e depois volte à posição original.', 'A primeira parte terminou. Podemos reservar um momento para verificar os detalhes. Quando tudo estiver certo, salve o resultado e feche a janela.'),
    'es': ('Gira hacia la ventana y luego vuelve a tu posición original.', 'La primera parte ha terminado. Podemos dedicar un momento a revisar los detalles. Cuando todo esté correcto, guarda el resultado y cierra la ventana.'),
    'ja': ('窓の方を向いてから、元の位置に戻ってください。', '最初の部分は完了しました。少し時間を取って詳細を確認しましょう。すべて正しければ、結果を保存してウィンドウを閉じてください。'),
    'ko': ('창문 쪽으로 돌아선 다음 원래 위치로 돌아오세요.', '첫 번째 부분이 끝났습니다. 잠시 세부 사항을 확인해 봅시다. 모든 것이 올바르면 결과를 저장하고 창을 닫으세요.'),
    'fr': ('Tournez-vous vers la fenêtre, puis revenez à votre position initiale.', 'La première partie est terminée. Nous pouvons prendre un moment pour vérifier les détails. Lorsque tout est correct, enregistrez le résultat et fermez la fenêtre.'),
    'ru': ('Повернитесь к окну, затем вернитесь в исходное положение.', 'Первая часть завершена. Мы можем немного подождать и проверить детали. Когда всё будет правильно, сохраните результат и закройте окно.'),
}


def language_key(code):
    return LANGUAGES[code][0]


def language_name(code):
    return LANGUAGES[code][1]

