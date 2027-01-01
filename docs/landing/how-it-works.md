1. A sending partner delivers a file to an inbound channel: an SFTP, FTP or mail account, an AS2 or
   HTTP endpoint, an S3 bucket, a local folder or a database table.
2. A route collects the file and parses each document in it with its grammar.
3. A translation rule picks the mapping for the document's partners and message type, and the
   mapping writes the output documents.
4. For EDI output, Spur wraps it in the receiving partner's envelope and numbers it, and an
   outbound channel delivers the output to the receiving partner.
5. Acknowledgements go back to the sending partner, and those the receiving partner returns are
   matched to the files sent.
6. Every step is recorded, so each file sent can be traced back to the file received.

Spur runs on a laptop with Docker or Podman and Compose, and is designed for your own AWS account
through its CDK app. Read [concepts](concepts.md) for each part in more depth.
