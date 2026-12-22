import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Base64;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

/** How a Java receiver checks that a webhook really came from Relay. */
public class Verify {
    static boolean isValid(String secret, String id, String timestamp, String body, String signature) throws Exception {
        if (Math.abs(System.currentTimeMillis() / 1000 - Long.parseLong(timestamp)) > 300) return false;
        Mac mac = Mac.getInstance("HmacSHA256");
        mac.init(new SecretKeySpec(Base64.getDecoder().decode(secret.replaceFirst("^whsec_", "")), "HmacSHA256"));
        byte[] digest = mac.doFinal((id + "." + timestamp + "." + body).getBytes(StandardCharsets.UTF_8));
        String expected = "v1," + Base64.getEncoder().encodeToString(digest);
        return MessageDigest.isEqual(expected.getBytes(StandardCharsets.UTF_8), signature.getBytes(StandardCharsets.UTF_8));
    }

    // Usage: java Verify.java <secret> <webhook-id> <webhook-timestamp> <body> <webhook-signature>
    public static void main(String[] a) throws Exception {
        System.out.println(isValid(a[0], a[1], a[2], a[3], a[4]));
    }
}
